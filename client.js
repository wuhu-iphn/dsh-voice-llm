/* global window, document, navigator, fetch, btoa, AudioContext, AbortController, TextDecoder */
/**
 * dsh-voice-llm / client —— 语音输入：按住说话 / 听写 / 语音消息。
 *
 * 核心差异（跟其他语音插件比）：两段式插入。
 *   ASR 原文先上屏（~150-400ms），润色回来再原地替换。
 *   替换用「草稿子串 + draftRev」双重 CAS 保护：用户中途改过或光标位置变了就放弃，不误删。
 *
 * 三种说话方式：
 *   - 按住说话：按住麦克风（或按住 hotkey），松开结束；拖走丢弃，Esc 取消
 *   - 听写：点波形按钮开始，停顿超过 vadSilenceMs 自动切句上屏，再点结束
 *   - 语音消息：按住波形按钮说话，说完停顿自动结束，messageAutoSendMs 内可撤销，超时自动发送
 *
 * 录音、编码、base64 全在浏览器侧完成，走本插件的宿主路由：
 *   GET  /dsh-voice-llm/config            → { hotkey, vadSilenceMs, messageAutoSendMs, modelReady, ... }
 *   POST /dsh-voice-llm/recognize         { audioBase64 }   → { text, audioSeconds, asrMs }
 *   POST /dsh-voice-llm/polish            { text }          → { text, route, ms }
 *   GET  /dsh-voice-llm/model             → { ready, dir, files[] }
 *   POST /dsh-voice-llm/model/download    → NDJSON 进度流
 */
window.__ModuleLoader__.load({
  id: 'dsh-voice-llm',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const API = '/dsh-voice-llm'
    const RATE = 16000
    const BLOCK = 1024
    const MIN_MS = 250
    const SEGMENT_MIN_MS = 320
    const MAX_MS = 180000
    const PROVIDER = 'llm-follow'
    const SILENCE_PEAK = 0.012
    const DRAG_AWAY_PX = 72
    const WAVE_BARS = 22
    const HOLD_ARM_MS = 200
    // VAD 兜底看门狗：Silero 迟迟不判 flush（噪声环境 / 模型不认这个人的声音）时，
    // 静音超过 silenceMs 的三倍还多就退回峰值判据切一刀，绝不让听写卡成"永远不出字"。
    const VAD_WATCHDOG_FACTOR = 3
    const VAD_WATCHDOG_PAD_MS = 1500
    // 攒够这么多个 16k 采样（约 100ms）再 POST 一次 /vad/feed：
    // 48k 设备上每 21ms 一块，不攒的话每秒 47 次 loopback 请求，纯粹浪费。
    const VAD_FEED_MIN_SAMPLES = 1600
    // 语音占比下限：一段音频里被 Silero 判成语音的批数至少要占这么多，才值得送 ASR。
    // 必须跟宿主 dsh/vad-decide.mjs 的 DENSITY_MIN 保持一致，否则同一段音频在
    // 「自动切句」和「点结束」两条路上会得到不同结论。
    const DENSITY_MIN = 0.15

    /* ─────────────── 音频 ─────────────── */

    function concatFloat(chunks, total) {
      const out = new Float32Array(total)
      let at = 0
      for (const chunk of chunks) {
        out.set(chunk, at)
        at += chunk.length
      }
      return out
    }

    function resampleTo16k(samples, rate) {
      if (rate === RATE || samples.length === 0) return samples
      const ratio = rate / RATE
      const length = Math.max(1, Math.floor(samples.length / ratio))
      const out = new Float32Array(length)
      for (let i = 0; i < length; i++) {
        const at = i * ratio
        const low = Math.floor(at)
        const high = Math.min(low + 1, samples.length - 1)
        const frac = at - low
        out[i] = samples[low] * (1 - frac) + samples[high] * frac
      }
      return out
    }

    function encodeWave(samples) {
      const bytes = new Uint8Array(44 + samples.length * 2)
      const view = new DataView(bytes.buffer)
      const text = (offset, value) => {
        for (let i = 0; i < value.length; i++) bytes[offset + i] = value.charCodeAt(i)
      }
      text(0, 'RIFF')
      view.setUint32(4, bytes.length - 8, true)
      text(8, 'WAVE')
      text(12, 'fmt ')
      view.setUint32(16, 16, true)
      view.setUint16(20, 1, true)
      view.setUint16(22, 1, true)
      view.setUint32(24, RATE, true)
      view.setUint32(28, RATE * 2, true)
      view.setUint16(32, 2, true)
      view.setUint16(34, 16, true)
      text(36, 'data')
      view.setUint32(40, samples.length * 2, true)
      for (let i = 0; i < samples.length; i++) {
        const value = Math.max(-1, Math.min(1, samples[i]))
        view.setInt16(44 + i * 2, Math.round(value < 0 ? value * 32768 : value * 32767), true)
      }
      return bytes
    }

    function audioBase64(bytes) {
      let binary = ''
      for (let i = 0; i < bytes.length; i += 8192) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192))
      }
      return btoa(binary)
    }

    /**
     * 一次 getUserMedia 可以一直录：
     *   silenceMs 有限 → 停顿超过它就切一段出来（听写 / 语音消息）
     *   silenceMs 极大 → 全程一段，靠 stop() 收尾（按住说话）
     */
    class Recorder {
      constructor(options) {
        const opts = options || {}
        this.onLevel = opts.onLevel || null
        this.onSegment = opts.onSegment || null
        this.silenceMs = typeof opts.silenceMs === 'number' ? opts.silenceMs : 700
        this.vad = opts.vad || null
        this.onDegrade = opts.onDegrade || null
        this.vadActive = false
        this.vadBuf = []
        this.vadBufLen = 0
        // 本段（自上次切句/丢弃以来）喂给 VAD 的批数与其中判成语音的批数。
        // 服务端按 ms 精确统计后决定 flush/discard；这里只做「点结束」时的兜底判定。
        this.segBatches = 0
        this.segSpeechBatches = 0
        this.stream = null
        this.context = null
        this.source = null
        this.node = null
        this.chunks = []
        this.total = 0
        this.rate = RATE
        this.startedAt = 0
        this.lastVoiceAt = 0
        this.segmentStartedAt = 0
        this.closed = false
        this.peak = 0
      }

      async start() {
        this.stream = await navigator.mediaDevices.getUserMedia({
          audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
          video: false,
        })
        this.context = new AudioContext()
        this.rate = this.context.sampleRate || RATE
        this.source = this.context.createMediaStreamSource(this.stream)
        this.node = this.context.createScriptProcessor(BLOCK, 1, 1)
        this.chunks = []
        this.total = 0
        this.startedAt = Date.now()
        this.segmentStartedAt = this.startedAt
        this.lastVoiceAt = this.startedAt
        this.node.onaudioprocess = (event) => {
          if (this.closed) return
          const input = event.inputBuffer.getChannelData(0)
          const copy = new Float32Array(input.length)
          copy.set(input)
          this.chunks.push(copy)
          this.total += copy.length
          const now = Date.now()
          let peak = 0
          for (let i = 0; i < copy.length; i += 4) {
            const v = Math.abs(copy[i])
            if (v > peak) peak = v
          }
          if (peak > this.peak) this.peak = peak
          if (peak >= SILENCE_PEAK) this.lastVoiceAt = now
          if (this.onLevel) this.onLevel(peak)
          if (!this.onSegment || this.silenceMs >= 60000) return
          if (this.vadActive) {
            const block = resampleTo16k(copy, this.rate)
            if (block.length === 0) return
            this.vadBuf.push(block)
            this.vadBufLen += block.length
            if (this.vadBufLen < VAD_FEED_MIN_SAMPLES) return
            const batch = this.vadBuf.length === 1 ? this.vadBuf[0] : concatFloat(this.vadBuf, this.vadBufLen)
            this.vadBuf = []
            this.vadBufLen = 0
            this.vad.feed(batch).then((out) => {
              if (this.closed || !this.vadActive) return
              if (!out) {
                // VAD 会话死了：立刻降级成峰值判据，别让听写变成哑巴。
                this.degrade()
                return
              }
              this.segBatches += 1
              if (out.speech) this.segSpeechBatches += 1
              // 整段都是空调/风扇/键盘声：缓冲区直接扔掉，不送 ASR。
              // 不扔的话 ASR 会返回 1~3 个字的垃圾，日志里 audioSec=3.7~4.8 → chars=1~3 就是它。
              if (out.discard) {
                this.drop()
                return
              }
              if (out.flush) this.emitSegment()
            })
            // 看门狗：Silero 认为"一直在说话"或干脆不认这段音频时，按峰值兜一刀。
            const limit = this.silenceMs * VAD_WATCHDOG_FACTOR + VAD_WATCHDOG_PAD_MS
            if (now - this.lastVoiceAt > limit && now - this.segmentStartedAt > limit) {
              this.emitSegment()
            }
            return
          }
          if (now - this.lastVoiceAt > this.silenceMs) {
            const quietFor = now - this.lastVoiceAt
            const spanMs = now - this.segmentStartedAt - quietFor
            if (spanMs >= SEGMENT_MIN_MS) this.emitSegment()
          }
        }
        // 先把 Silero VAD 会话开起来再接麦克风：会话没开成（模型没装 / 平台不支持 /
        // 宿主不支持）就自动退回音量峰值判据，一句都不会丢。
        if (this.vad && this.onSegment && this.silenceMs < 60000) {
          this.vadActive = (await this.vad.open()) === true
          if (!this.vadActive) this.notifyDegrade()
        }
        this.source.connect(this.node)
        this.node.connect(this.context.destination)
      }

      /** 切出当前累积采样并交给 onSegment（听写 / 语音消息用）。 */
      emitSegment() {
        const samples = this.take()
        this.resetSegmentClock()
        if (!samples) return
        try {
          this.onSegment(samples)
        } catch {}
      }

      /** 扔掉当前累积采样，不送识别（VAD 判定整段是杂音时用）。 */
      drop() {
        this.chunks = []
        this.total = 0
        this.resetSegmentClock()
      }

      resetSegmentClock() {
        this.segmentStartedAt = Date.now()
        this.lastVoiceAt = Date.now()
        this.segBatches = 0
        this.segSpeechBatches = 0
      }

      /**
       * 本段语音占比（按 VAD 批数）。没有 VAD 数据时返回 1 —— 宁可多识别一句，
       * 也不能在缺少判据时把用户说的话丢掉。
       */
      density() {
        if (this.segBatches === 0) return 1
        return this.segSpeechBatches / this.segBatches
      }

      /** Silero 用不了了：降级成音量峰值判句，并让 UI 知道。 */
      degrade() {
        if (!this.vadActive) return
        this.vadActive = false
        this.notifyDegrade()
      }

      notifyDegrade() {
        if (!this.onDegrade) return
        try {
          this.onDegrade()
        } catch {}
      }

      /** 取出并清空当前累积采样，返回 16k 单声道；太短或全静音返回 null。 */
      take() {
        const chunks = this.chunks
        const total = this.total
        const rate = this.rate
        this.chunks = []
        this.total = 0
        if (total === 0) return null
        const samples = resampleTo16k(concatFloat(chunks, total), rate)
        let peak = 0
        for (let i = 0; i < samples.length; i += 8) peak = Math.max(peak, Math.abs(samples[i]))
        if (peak < 0.004) return null
        return samples
      }

      elapsedMs() {
        return this.startedAt ? Date.now() - this.startedAt : 0
      }

      release() {
        this.closed = true
        if (this.vad) {
          this.vadActive = false
          this.vadBuf = []
          this.vadBufLen = 0
          this.vad.close()
        }
        try {
          if (this.node) this.node.disconnect()
        } catch {}
        try {
          if (this.source) this.source.disconnect()
        } catch {}
        try {
          if (this.stream) for (const track of this.stream.getTracks()) track.stop()
        } catch {}
        try {
          if (this.context && this.context.state !== 'closed') this.context.close()
        } catch {}
        this.node = null
        this.source = null
        this.stream = null
        this.context = null
      }

      /** 收尾并编码成 16k mono PCM16 WAV；太短、全静音或整段是杂音时返回 null。 */
      stop() {
        const elapsed = this.elapsedMs()
        // 手动点「结束」时，缓冲区里很可能只有环境杂音（用户以为说完了，其实在等）。
        // 以前这里只看 peak >= 0.004，空调声也能过，于是杂音整段被送去识别成垃圾文字。
        const tooSparse = this.vadActive && this.density() < DENSITY_MIN
        const samples = tooSparse ? null : this.take()
        if (tooSparse) this.drop()
        this.release()
        if (elapsed < MIN_MS || !samples) return null
        return encodeWave(samples)
      }
    }

    /**
     * Silero VAD 远程会话。切句判据放在宿主侧（子进程里的 sherpa.Vad），
     * 前端只负责把 16k 采样块按顺序喂过去，拿回 { speech, flush }。
     * 顺序靠 this.queue 串行保证 —— 并发 POST 会让服务端会话计时错乱。
     */
    class VadLink {
      constructor(silenceMs) {
        this.silenceMs = silenceMs
        this.id = ''
        this.disabled = false
        this.failed = false
        this.queue = Promise.resolve()
      }

      async open() {
        const res = await post('/vad/begin', { silenceMs: this.silenceMs })
        if (!res.ok) {
          this.failed = true
          return false
        }
        if (res.disabled === true) {
          this.disabled = true
          return false
        }
        this.id = typeof res.id === 'string' ? res.id : ''
        if (!this.id) {
          this.failed = true
          return false
        }
        return true
      }

      /** 喂一块 16k 采样；会话不可用时返回 null，调用方据此降级。 */
      feed(samples) {
        if (this.failed || this.disabled || !this.id) return Promise.resolve(null)
        const id = this.id
        this.queue = this.queue.then(async () => {
          if (this.failed || this.id !== id) return null
          try {
            const body = samples.buffer.slice(samples.byteOffset, samples.byteOffset + samples.byteLength)
            const response = await fetch(API + '/vad/feed?id=' + encodeURIComponent(id), {
              method: 'POST',
              headers: { 'content-type': 'application/octet-stream' },
              body,
              cache: 'no-store',
            })
            const data = await response.json().catch(() => null)
            if (!response.ok || !data || data.ok !== true) {
              this.failed = true
              return null
            }
            return {
              speech: data.speech === true,
              flush: data.flush === true,
              discard: data.discard === true,
            }
          } catch {
            this.failed = true
            return null
          }
        })
        return this.queue
      }

      close() {
        const id = this.id
        this.id = ''
        if (!id || this.failed || this.disabled) return
        fetch(API + '/vad/end?id=' + encodeURIComponent(id), { method: 'POST', cache: 'no-store' }).catch(() => {})
      }
    }

    /** 只有听写 / 语音消息需要判句；按住说话（silenceMs 极大）不建会话。 */
    function makeVadLink(silenceMs) {
      if (runtime.config.vadReady !== true) return null
      if (!Number.isFinite(silenceMs) || silenceMs >= 60000) return null
      return new VadLink(silenceMs)
    }

    /* ─────────────── 网络 ─────────────── */

    async function post(path, payload, signal) {
      try {
        const response = await fetch(API + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          cache: 'no-store',
          signal,
        })
        const data = await response.json().catch(() => null)
        if (!response.ok || !data || data.ok !== true) {
          return { ok: false, error: (data && data.error) || 'HTTP ' + response.status }
        }
        return data
      } catch (error) {
        if (error && error.name === 'AbortError') return { ok: false, error: '已取消' }
        return { ok: false, error: (error && error.message) || String(error) }
      }
    }

    async function getJson(path) {
      try {
        const response = await fetch(API + path, { cache: 'no-store' })
        const data = await response.json().catch(() => null)
        if (!response.ok || !data || data.ok !== true) return null
        return data
      } catch {
        return null
      }
    }

    /* ─────────────── 共享状态：right 槽按钮与 activity 槽面板共用同一套录音 ─────────────── */

    const DEFAULT_CONFIG = {
      hotkey: 'Control',
      vadSilenceMs: 700,
      messageAutoSendMs: 4000,
      polish: true,
      modelReady: true,
      asrMode: 'sensevoice',
      // Silero VAD 可用（本地模式 + 平台在白名单 + silero_vad.onnx 已就位）。
      // false 时 Recorder 退回 SILENCE_PEAK 音量阈值判句。
      vadReady: false,
      vadSegmentMinMs: SEGMENT_MIN_MS,
    }

    const listeners = new Set()
    const runtime = {
      config: { ...DEFAULT_CONFIG },
      configLoaded: false,
      actions: null,
      phase: 'idle', // idle | requesting | recording | busy
      mode: 'ptt', // ptt | dictation | message
      source: 'pointer', // pointer | hotkey
      hint: '',
      waves: [],
      elapsedMs: 0,
      countdown: 0,
      discard: false,
      model: null,
      downloading: null,
      recorder: null,
      queue: Promise.resolve(),
      wantStop: false,
      // 用户在识别中点了「结束」：队列里已排队的那句照常上屏，但它收尾时不能把
      // 面板状态改回 recording / idle —— 录音已经停了。
      stopping: false,
      modelDismissed: false,
    }

    function publish(patch) {
      if (patch) Object.assign(runtime, patch)
      for (const fn of listeners) {
        try {
          fn()
        } catch {}
      }
    }

    function useRuntime() {
      const [, bump] = React.useState(0)
      React.useEffect(() => {
        const fn = () => bump((v) => (v + 1) % 1000000)
        listeners.add(fn)
        return () => {
          listeners.delete(fn)
        }
      }, [])
      return runtime
    }

    function pushWave(peak) {
      runtime.waves.push(peak > 0.004 ? Math.min(1, peak * 6) : 0)
      if (runtime.waves.length > WAVE_BARS) runtime.waves.shift()
    }

    let hintTimer = 0
    function flash(text, ms) {
      runtime.hint = text || ''
      publish()
      if (hintTimer) clearTimeout(hintTimer)
      hintTimer = window.setTimeout(() => {
        runtime.hint = ''
        publish()
      }, ms || 2400)
    }

    /* ─────────────── 两段式插入 ─────────────── */

    // 渲染期的 draft 在异步回调里是旧值；组件每次渲染都把它刷进这个 ref。
    const draftRef = { current: '' }
    function trackDraft(value) {
      draftRef.current = typeof value === 'string' ? value : ''
    }
    function liveDraft() {
      return draftRef.current
    }

    /** 第一段：原文先上屏，返回锚点供第二段原地替换。 */
    function insertRaw(actions, raw) {
      if (!actions || !raw) return null
      const span = actions.captureInsertion()
      if (!actions.insertText(raw, span)) return null
      // 插入后 React 还没重渲染，draftRef 仍是插入前的真值 —— 提前把预期结果写进去，
      // 免得第二段润色回来时 CAS 读到旧草稿而白白放弃替换。
      const before = draftRef.current
      const at = Math.max(0, Math.min(before.length, span.start))
      draftRef.current = before.slice(0, at) + raw + before.slice(at)
      return { from: at, raw }
    }

    /** 第二段：润色回来原地替换。草稿被别人动过就放弃，绝不误删。 */
    function replaceRaw(actions, anchor, next) {
      if (!actions || !anchor || !next || next === anchor.raw) return false
      const { from, raw } = anchor
      if (liveDraft().slice(from, from + raw.length) !== raw) return false
      const fresh = actions.captureInsertion()
      return actions.insertText(next, { start: from, end: from + raw.length, draftRev: fresh.draftRev })
    }

    /** 听写切段时串行化，保证上屏顺序 = 说话顺序。 */
    function enqueue(task) {
      runtime.queue = runtime.queue.then(task).catch(() => {})
      return runtime.queue
    }

    /* ─────────────── 语音消息：可撤销窗口 + 自动发送 ─────────────── */

    let countdownTimer = 0
    function startCountdown() {
      const ms = Number(runtime.config.messageAutoSendMs)
      stopCountdown()
      if (!Number.isFinite(ms) || ms <= 0) return
      const startedAt = Date.now()
      runtime.countdown = ms
      publish()
      countdownTimer = window.setInterval(() => {
        const left = ms - (Date.now() - startedAt)
        runtime.countdown = left > 0 ? left : 0
        publish()
        if (left <= 0) {
          stopCountdown()
          const actions = runtime.actions
          if (actions && typeof actions.submit === 'function') {
            try {
              actions.submit()
            } catch {}
          }
        }
      }, 120)
    }

    function stopCountdown() {
      if (countdownTimer) clearInterval(countdownTimer)
      countdownTimer = 0
      if (runtime.countdown !== 0) {
        runtime.countdown = 0
        publish()
      }
    }

    /* ─────────────── 识别 + 润色 ─────────────── */

    async function recognizeAndInsert(input, options) {
      const opts = options || {}
      // 调用方可能给 16k 采样（听写切段）或已编码好的 WAV 字节（按住说话 / 听写收尾 / 语音消息）。
      // 绝不能对 WAV 字节再编码一次：44 字节 RIFF 头和 PCM 数据会被当成浮点采样，
      // 产出满幅削波的方波噪声、时长翻倍，ASR 只会返回乱码。
      const wav = input instanceof Uint8Array ? input : encodeWave(input)
      const asr = await post('/recognize', { audioBase64: audioBase64(wav), language: 'auto', providerId: PROVIDER })
      if (!asr.ok) {
        if (asr.error !== '已取消' && !opts.quiet) flash('识别失败：' + asr.error, 4000)
        return false
      }
      const raw = typeof asr.text === 'string' ? asr.text.trim() : ''
      if (!raw) {
        if (!opts.quiet) flash('没听清，再说一次', 1800)
        return false
      }
      const actions = runtime.actions
      if (!actions) {
        flash(raw, 6000)
        return false
      }
      const anchor = insertRaw(actions, raw)
      if (!anchor) {
        flash('输入框正忙，稍后再试', 2400)
        return false
      }
      if (opts.message) startCountdown()
      if (!runtime.config.polish) return true
      const polished = await post('/polish', { text: raw, providerId: PROVIDER })
      if (!polished.ok) return true
      const next = typeof polished.text === 'string' ? polished.text.trim() : ''
      if (!next) return true
      replaceRaw(actions, anchor, next)
      // 语音消息窗口里草稿被替换了，倒计时照旧，submit 会拿最新草稿。
      return true
    }

    /* ─────────────── 录音控制 ─────────────── */

    function recorderOptions(silenceMs) {
      return {
        silenceMs,
        vad: makeVadLink(silenceMs),
        onDegrade: () => flash('噪声判断不可用，已退回音量判句（杂音可能上屏）', 3500),
        onLevel: (peak) => {
          pushWave(peak)
          publish()
        },
      }
    }

    function startTicker(recorder) {
      recorder.ticker = window.setInterval(() => {
        runtime.elapsedMs = recorder.elapsedMs()
        publish()
      }, 200)
    }

    function clearRecorder(recorder) {
      if (recorder.guard) clearTimeout(recorder.guard)
      if (recorder.ticker) clearInterval(recorder.ticker)
    }

    function resetLive() {
      runtime.recorder = null
      runtime.phase = 'idle'
      runtime.wantStop = false
      runtime.waves = []
      runtime.elapsedMs = 0
      runtime.discard = false
      runtime.source = 'pointer'
      publish()
    }

    function micError(error) {
      const name = error && error.name
      if (name === 'NotAllowedError') return '没有麦克风权限'
      if (name === 'NotFoundError') return '找不到麦克风'
      return '麦克风打不开：' + ((error && error.message) || String(error))
    }

    const voice = {
      bindActions(actions) {
        runtime.actions = actions || null
      },

      async loadConfig() {
        if (runtime.configLoaded) return
        const data = await getJson('/config')
        if (!data) return
        runtime.config = {
          ...runtime.config,
          hotkey: typeof data.hotkey === 'string' && data.hotkey ? data.hotkey : DEFAULT_CONFIG.hotkey,
          vadSilenceMs: Number(data.vadSilenceMs) > 0 ? Number(data.vadSilenceMs) : DEFAULT_CONFIG.vadSilenceMs,
          messageAutoSendMs: Number.isFinite(Number(data.messageAutoSendMs))
            ? Number(data.messageAutoSendMs)
            : DEFAULT_CONFIG.messageAutoSendMs,
          polish: data.polish !== false,
          modelReady: data.modelReady !== false,
          asrMode: data.asrMode || DEFAULT_CONFIG.asrMode,
          vadReady: data.vadReady === true,
          vadSegmentMinMs:
            Number(data.vadSegmentMinMs) > 0 ? Number(data.vadSegmentMinMs) : DEFAULT_CONFIG.vadSegmentMinMs,
        }
        runtime.model = { ready: data.modelReady !== false, dir: data.modelDir, files: data.modelFiles || [] }
        runtime.configLoaded = true
        publish()
      },

      /** 清掉缓存的配置，下次挂载重新拉（下载完模型后调用）。 */
      reloadConfig() {
        runtime.configLoaded = false
        return voice.loadConfig()
      },

      modelMissing() {
        return runtime.config.asrMode === 'sensevoice' && runtime.config.modelReady === false
      },

      /* ---- 按住说话 ---- */
      async startPtt(source) {
        if (runtime.phase !== 'idle') return
        if (voice.modelMissing()) {
          flash('模型还没装：点波形按钮下载（229 MB）', 4500)
          return
        }
        runtime.mode = 'ptt'
        runtime.source = source || 'pointer'
        runtime.discard = false
        runtime.wantStop = false
        publish({ phase: 'requesting' })
        const recorder = new Recorder(recorderOptions(1e9))
        try {
          await recorder.start()
        } catch (error) {
          recorder.release()
          resetLive()
          flash(micError(error), 3000)
          return
        }
        runtime.recorder = recorder
        runtime.phase = 'recording'
        publish()
        // getMediaStream 是异步的：用户在开麦前就松手时，这里立刻收尾。
        if (runtime.wantStop) {
          runtime.wantStop = false
          void voice.finishPtt({ discard: runtime.discard })
          return
        }
        startTicker(recorder)
        recorder.guard = window.setTimeout(() => {
          if (runtime.recorder !== recorder) return
          void voice.finishPtt({})
        }, MAX_MS)
      },

      markDiscard() {
        if (runtime.phase !== 'recording' || runtime.mode !== 'ptt' || runtime.discard) return
        runtime.discard = true
        publish()
      },

      unmarkDiscard() {
        if (runtime.phase !== 'recording' || !runtime.discard) return
        runtime.discard = false
        publish()
      },

      async finishPtt(options) {
        const opts = options || {}
        const recorder = runtime.recorder
        if (runtime.mode !== 'ptt') return
        if (!recorder) {
          // 还在 requesting：记住「已经松手」，开麦成功后立刻收尾。
          if (runtime.phase === 'requesting') runtime.wantStop = true
          return
        }
        clearRecorder(recorder)
        const discard = opts.discard === true || runtime.discard
        const wav = recorder.stop()
        resetLive()
        if (discard) {
          flash('已丢弃', 1500)
          return
        }
        if (!wav) return
        runtime.phase = 'busy'
        publish()
        await enqueue(async () => {
          try {
            await recognizeAndInsert(wav, { quiet: false })
          } finally {
            if (runtime.phase === 'busy') {
              runtime.phase = 'idle'
              publish()
            }
          }
        })
      },

      /* ---- 听写 ---- */
      async startDictation() {
        if (runtime.phase === 'recording' && runtime.mode === 'dictation') {
          await voice.stopDictation()
          return
        }
        if (runtime.phase !== 'idle') return
        if (voice.modelMissing()) {
          flash('模型还没装：先下载（229 MB）', 4500)
          return
        }
        runtime.mode = 'dictation'
        runtime.source = 'pointer'
        runtime.stopping = false
        publish({ phase: 'requesting' })
        const recorder = new Recorder({
          ...recorderOptions(runtime.config.vadSilenceMs),
          onSegment: (samples) => {
            runtime.phase = 'busy'
            publish()
            void enqueue(async () => {
              try {
                await recognizeAndInsert(samples, { quiet: true })
              } finally {
                if (runtime.stopping) {
                  // 录音已被用户停掉，状态归 stopDictation 管
                } else if (runtime.phase === 'busy' && runtime.mode === 'dictation' && runtime.recorder) {
                  runtime.phase = 'recording'
                } else if (runtime.phase === 'busy') {
                  runtime.phase = 'idle'
                }
                publish()
              }
            })
          },
        })
        try {
          await recorder.start()
        } catch (error) {
          recorder.release()
          resetLive()
          flash(micError(error), 3000)
          return
        }
        runtime.recorder = recorder
        runtime.phase = 'recording'
        publish()
        startTicker(recorder)
        recorder.guard = window.setTimeout(() => {
          if (runtime.recorder !== recorder) return
          void voice.stopDictation()
        }, MAX_MS)
      },

      /**
       * 结束听写。识别中（busy）也必须能停：以前「结束」按钮只在 phase==='recording'
       * 时渲染，而一句正在识别时 phase 正好是 busy —— 用户点不到结束、点波形按钮又被
       * startDictation 的 phase!=='idle' 静默吞掉，于是「怎么点都停不下来」。
       * 现在 busy 也能停：停掉麦克风、丢掉尾段里没说完的杂音，已排队的那句照常上屏。
       */
      async stopDictation() {
        const recorder = runtime.recorder
        if (!recorder || runtime.mode !== 'dictation') return
        runtime.stopping = true
        clearRecorder(recorder)
        const tailWav = recorder.stop()
        resetLive()
        if (!tailWav) flash('已停止', 1200)
        else {
          runtime.phase = 'busy'
          publish()
        }
        // 排在已入队的句子后面跑：收尾时才把 stopping 放开
        await enqueue(async () => {
          try {
            if (tailWav) await recognizeAndInsert(tailWav, { quiet: true })
          } finally {
            runtime.stopping = false
            if (runtime.phase === 'busy') {
              runtime.phase = 'idle'
              publish()
            }
          }
        })
      },

      /* ---- 语音消息 ---- */
      async startMessage() {
        if (runtime.phase !== 'idle') return
        if (voice.modelMissing()) {
          flash('模型还没装：先下载（229 MB）', 4500)
          return
        }
        runtime.mode = 'message'
        runtime.source = 'pointer'
        publish({ phase: 'requesting' })
        const recorder = new Recorder({
          ...recorderOptions(Math.max(500, runtime.config.vadSilenceMs)),
          onSegment: (samples) => {
            // 说完停顿 → 自动收尾并进入可撤销窗口。
            void voice.finishMessage(samples)
          },
        })
        try {
          await recorder.start()
        } catch (error) {
          recorder.release()
          resetLive()
          flash(micError(error), 3000)
          return
        }
        runtime.recorder = recorder
        runtime.phase = 'recording'
        publish()
        startTicker(recorder)
        recorder.guard = window.setTimeout(() => {
          if (runtime.recorder !== recorder) return
          const tail = recorder.take()
          void voice.finishMessage(tail)
        }, MAX_MS)
      },

      async finishMessage(samples) {
        const recorder = runtime.recorder
        if (!recorder || runtime.mode !== 'message') return
        clearRecorder(recorder)
        const wav = samples ? encodeWave(samples) : recorder.stop()
        recorder.release()
        resetLive()
        if (!wav) {
          flash('说得太短', 1800)
          return
        }
        runtime.phase = 'busy'
        publish()
        await enqueue(async () => {
          try {
            await recognizeAndInsert(wav, { quiet: false, message: true })
          } finally {
            if (runtime.phase === 'busy') {
              runtime.phase = 'idle'
              publish()
            }
          }
        })
      },

      /* ---- 通用 ---- */
      cancel() {
        const recorder = runtime.recorder
        runtime.stopping = false
        if (recorder) {
          clearRecorder(recorder)
          recorder.release()
        }
        resetLive()
      },

      cancelMessage() {
        stopCountdown()
        flash('已取消发送，文字留在输入框', 2200)
      },

      sendMessage() {
        stopCountdown()
        const actions = runtime.actions
        if (actions && typeof actions.submit === 'function') {
          try {
            actions.submit()
          } catch {}
        }
      },

      /** 下载 SenseVoice 模型（NDJSON 流式进度）。 */
      async download(mirror) {
        if (runtime.downloading) return
        runtime.downloading = { file: '', received: 0, total: 0 }
        publish()
        const controller = new AbortController()
        runtime.abortDownload = () => controller.abort()
        try {
          const response = await fetch(API + '/model/download', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mirror: mirror || '' }),
            cache: 'no-store',
            signal: controller.signal,
          })
          if (!response.ok || !response.body) {
            flash('下载启动失败：HTTP ' + response.status, 4000)
            return
          }
          const reader = response.body.getReader()
          const decoder = new TextDecoder()
          let buffer = ''
          let finished = false
          for (;;) {
            const chunk = await reader.read()
            if (chunk.done) break
            buffer += decoder.decode(chunk.value, { stream: true })
            let at = buffer.indexOf('\n')
            while (at >= 0) {
              const line = buffer.slice(0, at).trim()
              buffer = buffer.slice(at + 1)
              at = buffer.indexOf('\n')
              if (!line) continue
              let event = null
              try {
                event = JSON.parse(line)
              } catch {
                continue
              }
              if (!event) continue
              if (event.type === 'start' || event.type === 'progress') {
                runtime.downloading = {
                  file: event.file || (runtime.downloading && runtime.downloading.file) || '',
                  received: event.received || 0,
                  total: event.total || 0,
                }
                publish()
              } else if (event.type === 'warn') {
                flash('可选文件跳过：' + (event.file || ''), 2500)
              } else if (event.type === 'error') {
                flash('下载失败：' + event.error, 5000)
              } else if (event.type === 'done') {
                finished = true
                runtime.model = event.status || null
                runtime.config.modelReady = true
                publish()
              }
            }
          }
          if (finished) flash('模型就绪，可以说话了', 3000)
          await voice.reloadConfig()
        } catch (error) {
          if (!(error && error.name === 'AbortError')) flash('下载中断：' + ((error && error.message) || ''), 4000)
        } finally {
          runtime.downloading = null
          runtime.abortDownload = null
          publish()
        }
      },
    }

    /* ─────────────── 键盘按住说话 ─────────────── */

    const HOTKEY_ALIASES = {
      control: 'Control',
      ctrl: 'Control',
      alt: 'Alt',
      option: 'Alt',
      shift: 'Shift',
      meta: 'Meta',
      cmd: 'Meta',
      command: 'Meta',
    }

    const MODIFIER_KEYS = { Control: 1, Alt: 1, Shift: 1, Meta: 1 }

    function normalizeHotkey(raw) {
      if (typeof raw !== 'string' || !raw.trim()) return 'Control'
      const key = raw.trim()
      const alias = HOTKEY_ALIASES[key.toLowerCase()]
      if (alias) return alias
      if (key.length === 1) return key.toUpperCase()
      return key
    }

    function hotkeyMatches(event, hotkey) {
      const target = normalizeHotkey(hotkey)
      if (target === 'Meta') return event.key === 'Meta' || event.key === 'OS'
      if (target.length === 1) return event.key.toUpperCase() === target
      return event.key === target
    }

    function typingInText(target) {
      if (!target || typeof target !== 'object') return false
      const tag = String(target.tagName || '').toLowerCase()
      return tag === 'input' || tag === 'textarea' || target.isContentEditable === true
    }

    function installKeyboard(options) {
      const state = { holdTimer: 0, holding: false, combo: false }
      const clearHold = () => {
        if (state.holdTimer) clearTimeout(state.holdTimer)
        state.holdTimer = 0
      }
      const onKeyDown = (event) => {
        if (event.repeat) return
        if (event.key === 'Escape') {
          if (runtime.phase === 'recording' || runtime.phase === 'busy') {
            state.combo = true
            state.holding = false
            clearHold()
            voice.cancel()
            flash('已取消', 1500)
          } else if (runtime.countdown > 0) {
            voice.cancelMessage()
          }
          return
        }
        const target = normalizeHotkey(runtime.config.hotkey)
        // 按住主键期间又敲了别的键 → 是组合键（Ctrl+C 之类），这次不算说话。
        if (state.holdTimer || state.holding) {
          // 按住热键期间按下任何别的键都算组合键（Ctrl+C / Alt+Tab），这次不录音。
          if (!hotkeyMatches(event, target)) {
            state.combo = true
            clearHold()
            if (state.holding && runtime.phase === 'recording') {
              state.holding = false
              voice.cancel()
            }
            return
          }
        }
        if (!hotkeyMatches(event, target)) return
        // 非修饰键热键（F9 之类）在输入框里打字时不抢。
        if (!MODIFIER_KEYS[target] && typingInText(event.target)) return
        if (runtime.phase !== 'idle') return
        if (runtime.countdown > 0) stopCountdown()
        state.combo = false
        // 延迟 200ms 再开麦：给了组合键一个暴露的窗口，Ctrl+C 不会闪出录音。
        clearHold()
        state.holdTimer = window.setTimeout(() => {
          state.holdTimer = 0
          if (runtime.phase !== 'idle' || state.combo) return
          state.holding = true
          void voice.startPtt('hotkey')
        }, HOLD_ARM_MS)
      }
      const onKeyUp = (event) => {
        const target = normalizeHotkey(runtime.config.hotkey)
        if (!hotkeyMatches(event, target)) return
        clearHold()
        if (!state.holding) {
          state.combo = false
          return
        }
        state.holding = false
        if (state.combo) {
          state.combo = false
          if (runtime.phase === 'recording') voice.cancel()
          return
        }
        if (runtime.phase === 'recording' && runtime.mode === 'ptt') void voice.finishPtt({})
      }
      const onBlur = () => {
        clearHold()
        if (state.holding || runtime.phase === 'recording') {
          state.holding = false
          voice.cancel()
        }
      }
      window.addEventListener('keydown', onKeyDown, true)
      window.addEventListener('keyup', onKeyUp, true)
      window.addEventListener('blur', onBlur)
      void options
      return () => {
        clearHold()
        window.removeEventListener('keydown', onKeyDown, true)
        window.removeEventListener('keyup', onKeyUp, true)
        window.removeEventListener('blur', onBlur)
      }
    }

    /* ─────────────── 样式 ─────────────── */

    const STYLE_ID = 'dsh-voice-llm-style'
    const CSS = [
      '.dvl-wrap{position:relative;display:inline-flex;align-items:center;gap:2px}',
      '.dvl-btn{display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;',
      'padding:0;border:0;border-radius:8px;background:transparent;color:var(--dsh-color-text-secondary,#8a8f98);',
      'cursor:pointer;position:relative;transition:background .15s,color .15s,transform .1s;outline:none;font-family:inherit}',
      '.dvl-btn:hover{background:rgba(127,127,127,.14);color:var(--dsh-color-text-primary,#e6e6e6)}',
      '.dvl-btn:active{transform:scale(.94)}',
      '.dvl-btn[data-phase="recording"]{color:#e5484d;background:rgba(229,72,77,.14)}',
      '.dvl-btn[data-phase="busy"]{cursor:progress;opacity:.7}',
      '.dvl-btn:disabled{cursor:not-allowed;opacity:.45}',
      '.dvl-dot{position:absolute;top:3px;right:3px;width:6px;height:6px;border-radius:50%;background:#f5a524}',
      '.dvl-hint{position:absolute;bottom:calc(100% + 6px);right:0;white-space:nowrap;font-size:11px;',
      'line-height:1.5;padding:3px 7px;border-radius:6px;background:rgba(30,30,32,.94);color:#eee;',
      'pointer-events:none;opacity:0;transform:translateY(3px);transition:opacity .15s,transform .15s;z-index:30}',
      '.dvl-wrap:hover .dvl-hint,.dvl-hint[data-show="1"]{opacity:1;transform:none}',
      '.dvl-bar{display:flex;align-items:center;gap:8px;flex:1 1 auto;min-width:0;height:30px;padding:0 8px;',
      'border-radius:8px;background:rgba(127,127,127,.10);font-size:12px;color:var(--dsh-color-text-secondary,#8a8f98);',
      'font-family:inherit;box-sizing:border-box}',
      '.dvl-bar[data-discard="1"]{background:rgba(229,72,77,.13);color:#e5484d}',
      '.dvl-wave{display:flex;align-items:center;gap:2px;height:18px;flex:0 0 auto}',
      '.dvl-wave i{display:block;width:2.5px;border-radius:2px;background:currentColor;opacity:.75;height:3px}',
      '.dvl-label{flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;line-height:1}',
      '.dvl-time{font-variant-numeric:tabular-nums;opacity:.75;flex:0 0 auto;line-height:1}',
      '.dvl-act{display:inline-flex;align-items:center;justify-content:center;height:22px;padding:0 9px;border:0;',
      'border-radius:6px;background:rgba(127,127,127,.16);color:inherit;font-size:12px;cursor:pointer;',
      'font-family:inherit;line-height:1;flex:0 0 auto}',
      '.dvl-act:hover{background:rgba(127,127,127,.26)}',
      '.dvl-act[data-primary="1"]{background:#e5484d;color:#fff}',
      '.dvl-act[data-primary="1"]:hover{background:#d13d42}',
      '.dvl-progress{position:relative;flex:1 1 auto;height:4px;border-radius:2px;background:rgba(127,127,127,.24);',
      'overflow:hidden;min-width:60px}',
      '.dvl-progress span{position:absolute;top:0;bottom:0;left:0;background:#e5484d;transition:width .2s}',
    ].join('')

    function ensureStyle() {
      if (document.getElementById(STYLE_ID)) return
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = CSS
      document.head.appendChild(style)
    }

    /* ─────────────── 图标与小工具 ─────────────── */

    const MIC_PATH =
      'M12 3a3 3 0 0 1 3 3v6a3 3 0 1 1-6 0V6a3 3 0 0 1 3-3Zm7 9a7 7 0 0 1-14 0m7 7v3m-4 0h8'

    function MicIcon({ size }) {
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
        h('path', {
          d: MIC_PATH,
          stroke: 'currentColor',
          strokeWidth: 1.9,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      )
    }

    const WAVE_PATH = 'M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4'
    function WaveIcon({ size }) {
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
        h('path', { d: WAVE_PATH, stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round' }),
      )
    }

    function formatMs(ms) {
      const total = Math.max(0, Math.round(ms / 1000))
      const m = Math.floor(total / 60)
      const s = total % 60
      return m + ':' + (s < 10 ? '0' + s : String(s))
    }

    function formatMB(bytes) {
      if (!bytes) return '?'
      return (bytes / 1024 / 1024).toFixed(1) + ' MB'
    }

    /** 插槽偶尔不给 useInput（MaybeSnapshotSelectorHook），给个稳定的空 hook 保 hook 顺序。 */
    function noInput() {
      return undefined
    }

    /* ─────────────── right 槽：按住说话的麦克风 ─────────────── */

    function MicButton(props) {
      const state = useRuntime()
      const actions = props.inputActions
      const useInput = typeof props.useInput === 'function' ? props.useInput : noInput

      React.useEffect(() => {
        voice.bindActions(actions)
        void voice.loadConfig()
      }, [actions])
      trackDraft(useInput((state) => state.draft))

      const pointer = React.useRef({ x: 0, y: 0, moved: false })
      const recording = state.phase === 'recording' && state.mode === 'ptt'
      const busy = state.phase === 'busy' || state.phase === 'requesting'

      const onPointerDown = (event) => {
        if (event.button !== undefined && event.button !== 0) return
        if (props.locked) return
        event.preventDefault()
        pointer.current = { x: event.clientX, y: event.clientY, moved: false }
        try {
          event.currentTarget.setPointerCapture(event.pointerId)
        } catch {}
        void voice.startPtt('pointer')
      }
      const onPointerMove = (event) => {
        if (!recording) return
        const dx = event.clientX - pointer.current.x
        const dy = event.clientY - pointer.current.y
        const far = Math.sqrt(dx * dx + dy * dy) > DRAG_AWAY_PX
        if (far && !pointer.current.moved) {
          pointer.current.moved = true
          voice.markDiscard()
        } else if (!far && pointer.current.moved) {
          pointer.current.moved = false
          voice.unmarkDiscard()
        }
      }
      const onPointerUp = (event) => {
        event.preventDefault()
        // requesting（麦克风还没起来）就松手也要收尾，否则会一直录下去。
        if (!recording && !busy) return
        void voice.finishPtt({ discard: pointer.current.moved })
      }

      const title = recording
        ? state.discard
          ? '松开丢弃'
          : '正在听…松开结束（拖走丢弃，Esc 取消）'
        : '按住说话 · 键盘 ' + normalizeHotkey(state.config.hotkey) + '（拖走丢弃）'

      return h(
        'span',
        { className: 'dvl-wrap' },
        h(
          'button',
          {
            type: 'button',
            className: 'dvl-btn',
            'data-phase': recording ? 'recording' : busy ? 'busy' : 'idle',
            title,
            'aria-label': '按住说话',
            disabled: props.locked,
            onPointerDown,
            onPointerMove,
            onPointerUp,
            onPointerCancel: onPointerUp,
            onContextMenu: (event) => event.preventDefault(),
          },
          h(MicIcon, { size: 17 }),
          state.config.modelReady === false ? h('span', { className: 'dvl-dot' }) : null,
        ),
        h('span', { className: 'dvl-hint', 'data-show': state.hint ? '1' : '0' }, state.hint),
      )
    }

    /* ─────────────── activity 槽：听写 / 语音消息 / 下载进度 ─────────────── */

    function VoiceBar(props) {
      const state = useRuntime()
      const actions = props.inputActions
      const useInput = typeof props.useInput === 'function' ? props.useInput : noInput
      const onActiveChange = props.onActiveChange

      React.useEffect(() => {
        voice.bindActions(actions)
        void voice.loadConfig()
      }, [actions])
      trackDraft(useInput((state) => state.draft))

      // 按住说话期间不展开：麦克风按钮原地变红更顺手，也避免按住时按钮被隐藏。
      const pttLive = state.mode === 'ptt' && (state.phase === 'recording' || state.phase === 'requesting' || state.phase === 'busy')
      const expanded =
        (!pttLive &&
          (state.phase === 'recording' || state.phase === 'requesting' || state.phase === 'busy')) ||
        state.countdown > 0 ||
        state.downloading !== null ||
        (state.config.modelReady === false && state.config.asrMode === 'sensevoice' && !state.modelDismissed)

      React.useLayoutEffect(() => {
        if (typeof onActiveChange === 'function') onActiveChange(expanded)
        return () => {
          if (typeof onActiveChange === 'function') onActiveChange(false)
        }
      }, [expanded, onActiveChange])

      React.useEffect(
        () => () => {
          voice.cancel()
        },
        [],
      )

      const pointer = React.useRef({ timer: 0, mode: 'dictation' })
      const startDictation = () => void voice.startDictation()

      const onWavePointerDown = (event) => {
        if (event.button !== undefined && event.button !== 0) return
        event.preventDefault()
        try {
          event.currentTarget.setPointerCapture(event.pointerId)
        } catch {}
        // 按住 = 语音消息；轻点 = 听写开关。350ms 后还没松手就进语音消息。
        pointer.current.mode = 'dictation'
        if (state.mode === 'dictation' && (state.phase === 'recording' || state.phase === 'busy')) return
        if (state.phase !== 'idle') return
        pointer.current.timer = window.setTimeout(() => {
          pointer.current.timer = 0
          pointer.current.mode = 'message'
          void voice.startMessage()
        }, 350)
      }
      const onWavePointerUp = (event) => {
        event.preventDefault()
        if (pointer.current.timer) {
          clearTimeout(pointer.current.timer)
          pointer.current.timer = 0
          if (state.mode === 'dictation' && (state.phase === 'recording' || state.phase === 'busy')) {
            void voice.stopDictation()
            return
          }
          startDictation()
          return
        }
        if (pointer.current.mode === 'message' && state.phase === 'recording' && state.mode === 'message') {
          const recorder = state.recorder
          const tail = recorder ? recorder.take() : null
          void voice.finishMessage(tail)
        }
      }

      // 空闲且在下载模型提示下：给一键下载入口。
      if (
        state.config.modelReady === false &&
        state.config.asrMode === 'sensevoice' &&
        !state.downloading &&
        !state.modelDismissed
      ) {
        return h(
          'div',
          { className: 'dvl-bar' },
          h('span', { className: 'dvl-label' }, 'SenseVoice 模型未安装（约 229 MB，下载后离线识别）'),
          h(
            'button',
            { type: 'button', className: 'dvl-act', 'data-primary': '1', onClick: () => void voice.download('') },
            '下载模型',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dvl-act',
              onClick: () => {
                runtime.modelDismissed = true
                publish()
              },
            },
            '稍后',
          ),
        )
      }

      if (state.downloading) {
        const d = state.downloading
        const pct = d.total > 0 ? Math.min(100, Math.round((d.received / d.total) * 100)) : 0
        return h(
          'div',
          { className: 'dvl-bar' },
          h('span', { className: 'dvl-label' }, '下载 ' + (d.file || '模型') + ' · ' + pct + '%'),
          h('span', { className: 'dvl-progress' }, h('span', { style: { width: pct + '%' } })),
          h('span', { className: 'dvl-time' }, formatMB(d.received) + ' / ' + formatMB(d.total)),
          h(
            'button',
            {
              type: 'button',
              className: 'dvl-act',
              onClick: () => {
                if (runtime.abortDownload) runtime.abortDownload()
              },
            },
            '取消',
          ),
        )
      }

      if (state.countdown > 0) {
        const secs = Math.max(1, Math.ceil(state.countdown / 1000))
        return h(
          'div',
          { className: 'dvl-bar' },
          h('span', { className: 'dvl-label' }, '语音消息 · ' + secs + ' 秒后发送'),
          h('button', { type: 'button', className: 'dvl-act', onClick: () => voice.cancelMessage() }, '撤销'),
          h(
            'button',
            { type: 'button', className: 'dvl-act', 'data-primary': '1', onClick: () => voice.sendMessage() },
            '发送',
          ),
        )
      }

      if (state.phase === 'idle') {
        return h(
          'span',
          { className: 'dvl-wrap' },
          h(
            'button',
            {
              type: 'button',
              className: 'dvl-btn',
              title: '点一下 = 听写（停顿自动上屏）；按住 = 语音消息（说完自动发送）',
              'aria-label': '语音听写',
              onPointerDown: onWavePointerDown,
              onPointerUp: onWavePointerUp,
              onPointerCancel: onWavePointerUp,
              onContextMenu: (event) => event.preventDefault(),
            },
            h(WaveIcon, { size: 17 }),
          ),
          h('span', { className: 'dvl-hint', 'data-show': state.hint ? '1' : '0' }, state.hint),
        )
      }

      const bars = []
      const waves = state.waves.length ? state.waves : new Array(WAVE_BARS).fill(0)
      const padded = waves.concat(new Array(Math.max(0, WAVE_BARS - waves.length)).fill(0))
      const shown = padded.slice(padded.length - WAVE_BARS)
      for (let i = 0; i < WAVE_BARS; i++) {
        const height = Math.max(3, Math.min(18, Math.round(shown[i] * 20)))
        bars.push(h('i', { key: i, style: { height: height + 'px' } }))
      }

      let label = ''
      if (state.phase === 'requesting') label = '麦克风启动中…'
      else if (state.phase === 'busy') {
        label = state.mode === 'dictation' ? '识别中…（点「结束」停止录音）' : '识别中…'
      }
      else if (state.mode === 'ptt') label = state.discard ? '松开丢弃' : '正在听…松开结束'
      else if (state.mode === 'dictation') label = '听写中 · 停顿 ' + state.config.vadSilenceMs + 'ms 上屏'
      else if (state.mode === 'message') label = '语音消息 · 说完自动结束'

      return h(
        'div',
        { className: 'dvl-bar', 'data-discard': state.discard ? '1' : '0' },
        h('span', { className: 'dvl-wave' }, bars),
        h('span', { className: 'dvl-label' }, label),
        state.elapsedMs > 0 ? h('span', { className: 'dvl-time' }, formatMs(state.elapsedMs)) : null,
        state.mode === 'dictation' && (state.phase === 'recording' || state.phase === 'busy')
          ? h(
              'button',
              {
                type: 'button',
                className: 'dvl-act',
                'data-primary': '1',
                onClick: () => void voice.stopDictation(),
              },
              '结束',
            )
          : null,
        state.mode === 'message' && (state.phase === 'recording' || state.phase === 'requesting')
          ? h(
              'button',
              {
                type: 'button',
                className: 'dvl-act',
                onClick: () => {
                  const recorder = state.recorder
                  const tail = recorder ? recorder.take() : null
                  void voice.finishMessage(tail)
                },
              },
              '结束',
            )
          : null,
        h('button', { type: 'button', className: 'dvl-act', onClick: () => voice.cancel() }, '取消'),
      )
    }

    /* ─────────────── 注册 ─────────────── */

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(() => {
          ensureStyle()
          return () => {
            const style = document.getElementById(STYLE_ID)
            if (style) style.remove()
          }
        }, 'voice-llm: 样式')

        ctx.slots.inject('conversation.input.right', () =>
          ctx.slots.register({ name: 'conversation.input.right', id: 'dsh-voice-llm-mic', order: 40 }, MicButton),
        )

        ctx.slots.inject('conversation.input.activity', () =>
          ctx.slots.register({ name: 'conversation.input.activity', id: 'dsh-voice-llm-bar' }, VoiceBar),
        )

        // 键盘按住说话跟 UI 无关，装一次就够，别依赖某个插槽是否挂载。
        ctx.effect(() => installKeyboard({}), 'voice-llm: 按住 hotkey 说话')
      },
    }
  },
})