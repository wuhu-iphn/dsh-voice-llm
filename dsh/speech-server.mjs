/**
 * dsh-voice-llm · 语音子进程里的 loopback HTTP 服务。
 *
 * 为什么是子进程 + loopback HTTP（而不是 worker_threads）：
 *   sherpa-onnx 是原生扩展，段错误会连宿主主进程一起带走。放进独立子进程，
 *   崩了只丢这一句识别，宿主照活，下一句重新拉起即可。
 *
 * 安全：只听 127.0.0.1 的动态端口；每次拉起生成 64 位 hex bearer token，
 * 用 timingSafeEqual 比对；进程一启动就把 token 从 env 里删掉。
 *
 * 路由（除 /vad/begin 与 /vad/end 外，body 一律是裸 little-endian Float32，16k 单声道）：
 *   POST /transcribe?language=xx              → { text }
 *   POST /vad/begin  { silenceMs, segmentMinMs } → { id }
 *   POST /vad/feed?id=xx  (Float32)            → { speech, flush, discard }
 *   POST /vad/end?id=xx                        → { ok: true }
 */
import { createServer } from 'node:http'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { decideSegment } from './vad-decide.mjs'

const TOKEN_RE = /^[a-f0-9]{64}$/
const SAMPLE_RATE = 16000

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > maxBytes) {
        reject(Object.assign(new Error('payload too large'), { code: 'invalid-input', status: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function toFloat32(buffer) {
  if (buffer.length === 0 || buffer.length % 4 !== 0) {
    throw Object.assign(new Error('body must be raw Float32 samples'), { code: 'invalid-input', status: 400 })
  }
  // 拷贝一份：Buffer 可能是共享内存池的一个视图，不能直接当 Float32Array 用
  const copy = new Uint8Array(buffer.length)
  copy.set(buffer)
  return new Float32Array(copy.buffer)
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/**
 * vad.feed 可以返回 boolean（桩/简化实现）或 { speech, voicedMs, quietMs }（真实 VAD，
 * 逐 512 帧统计）。两种都归一成后者。
 */
function normalizeFeed(result, blockMs) {
  if (typeof result === 'boolean') {
    return result
      ? { speech: true, voicedMs: blockMs, quietMs: 0 }
      : { speech: false, voicedMs: 0, quietMs: blockMs }
  }
  const speech = result?.speech === true
  const voicedMs = num(result?.voicedMs) ?? (speech ? blockMs : 0)
  const quietMs = num(result?.quietMs) ?? (speech ? 0 : blockMs)
  return { speech, voicedMs, quietMs }
}

/**
 * @param {object} options
 * @param {string} options.token         64 位小写 hex
 * @param {number} [options.maxAudioBytes]
 * @param {{transcribe(samples: Float32Array, opts: {language: string}): {text: string}}} options.transcriber
 * @param {{reset(): void, feed(samples: Float32Array): boolean|object}} options.vad
 */
export async function startSpeechServer({ token, maxAudioBytes = 8 * 1024 * 1024, transcriber, vad }) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) {
    throw new Error('DSH_SPEECH_TOKEN must be 64 lowercase hex characters')
  }
  if (!transcriber || typeof transcriber.transcribe !== 'function') throw new Error('transcriber is required')
  if (!vad || typeof vad.feed !== 'function' || typeof vad.reset !== 'function') throw new Error('vad is required')

  const expected = Buffer.from(`Bearer ${token}`)
  /**
   * totalMs：本段自上次切句/丢弃以来累计喂进来的音频总时长（语音 + 静音），
   * 用来算「语音占比」，把空调风扇键盘声那种整段杂音识别成垃圾的情况挡掉。
   * @type {Map<string, {silenceMs:number, segmentMinMs:number, voicedMs:number, totalMs:number, lastSpeechAt:number}>} */
  const sessions = new Map()

  const server = createServer(async (req, res) => {
    try {
      const provided = Buffer.from(String(req.headers.authorization || ''))
      if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
        return sendJson(res, 401, { error: 'unauthorized', code: 'unauthorized' })
      }
      if (req.method !== 'POST') return sendJson(res, 404, { error: 'not found', code: 'not-found' })
      const url = new URL(req.url, 'http://127.0.0.1')
      const path = url.pathname

      if (path === '/transcribe') {
        const declared = Number(req.headers['content-length'])
        if (Number.isSafeInteger(declared) && declared > maxAudioBytes) {
          return sendJson(res, 413, { error: 'audio too large', code: 'invalid-input' })
        }
        const samples = toFloat32(await readBody(req, maxAudioBytes))
        const language = url.searchParams.get('language') || 'auto'
        const out = transcriber.transcribe(samples, { language })
        return sendJson(res, 200, { text: typeof out?.text === 'string' ? out.text : '' })
      }

      if (path === '/vad/begin') {
        const raw = await readBody(req, 64 * 1024)
        let body = {}
        try { body = raw.length ? JSON.parse(raw.toString('utf8')) : {} } catch {}
        const silenceMs = Number(body.silenceMs)
        const segmentMinMs = Number(body.segmentMinMs)
        if (!Number.isFinite(silenceMs) || silenceMs >= 60000) {
          return sendJson(res, 400, { error: 'vad disabled: not needed for this mode', code: 'vad-disabled' })
        }
        vad.reset()
        const id = randomUUID()
        sessions.set(id, {
          silenceMs,
          segmentMinMs: Number.isFinite(segmentMinMs) ? segmentMinMs : 0,
          voicedMs: 0,
          totalMs: 0,
          lastSpeechAt: Date.now(),
        })
        return sendJson(res, 200, { id })
      }

      if (path === '/vad/feed') {
        const id = url.searchParams.get('id') || ''
        const session = sessions.get(id)
        if (!session) return sendJson(res, 404, { error: `unknown vad session ${id}`, code: 'unknown-session' })
        const samples = toFloat32(await readBody(req, maxAudioBytes))
        const blockMs = (samples.length / SAMPLE_RATE) * 1000
        const fed = normalizeFeed(vad.feed(samples), blockMs)
        const now = Date.now()
        // 语音时长按采样累加（可复现）；静音时长按墙上时钟——
        // 用户「停多久算一句说完」是真实时间体验，采样块大小不该改变这个阈值。
        let quietMs
        if (fed.speech) {
          session.voicedMs += fed.voicedMs
          session.lastSpeechAt = now
          quietMs = 0
        } else {
          quietMs = now - session.lastSpeechAt
        }
        session.totalMs += blockMs
        const decision = decideSegment({
          speech: fed.speech,
          voicedMs: session.voicedMs,
          quietMs,
          silenceMs: session.silenceMs,
          segmentMinMs: session.segmentMinMs,
          totalMs: session.totalMs,
        })
        if (decision !== 'hold') {
          // flush 与 discard 都要把累计清零：discard 扔掉的是缓冲区里已经攒下的杂音，
          // 下一段必须从头计数，否则上一段的静音时长会把下一句的占比稀释成 0。
          session.voicedMs = 0
          session.totalMs = 0
          session.lastSpeechAt = now
        }
        return sendJson(res, 200, {
          speech: fed.speech,
          flush: decision === 'flush',
          discard: decision === 'discard',
        })
      }

      if (path === '/vad/end') {
        const id = url.searchParams.get('id') || ''
        sessions.delete(id)
        return sendJson(res, 200, { ok: true })
      }

      return sendJson(res, 404, { error: 'not found', code: 'not-found' })
    } catch (error) {
      const status = Number(error?.status) || 500
      return sendJson(res, status, { error: (error && error.message) || String(error), code: error?.code || 'internal' })
    }
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })

  return {
    port: server.address().port,
    close: () => new Promise((resolve) => { sessions.clear(); server.close(() => resolve()) }),
  }
}