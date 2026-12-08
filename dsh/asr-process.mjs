/**
 * dsh-voice-llm · 语音子进程宿主（宿主侧）。
 *
 * 为什么不用 worker_threads：sherpa-onnx 是原生扩展，段错误会把整个 DSH 主进程带走。
 * 这里用 node:child_process 起一个独立进程跑识别 + VAD，崩了只丢这一句，
 * 宿主照活，下一次调用自动重新拉起。
 *
 * 握手：子进程启动后往 stdout 写一行 {"port":1234}，这里读到就算就绪。
 * 鉴权：每次拉起生成 64 位小写 hex bearer token，只在 127.0.0.1 上用。
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const DEFAULT_ENTRY = join(here, 'asr-child.mjs')
const STDERR_KEEP = 8192

export class ProcessAsr {
  /**
   * @param {object} options
   * @param {string} options.sherpaDir
   * @param {string} options.modelDir
   * @param {number} [options.numThreads]
   * @param {number} [options.loadTimeoutMs]
   * @param {number} [options.maxAudioBytes]
   * @param {number} [options.requestTimeoutMs]
   * @param {string} [options.entry]      子进程入口（测试时换成桩）
   * @param {Record<string,string>} [options.env]
   * @param {object} [options.vad]        透传给子进程的 VAD 参数
   * @param {(line: string) => void} [options.log]
   */
  constructor(options = {}) {
    this.sherpaDir = options.sherpaDir || ''
    this.modelDir = options.modelDir || ''
    this.numThreads = options.numThreads || 4
    this.loadTimeoutMs = options.loadTimeoutMs || 30000
    this.maxAudioBytes = options.maxAudioBytes || 8 * 1024 * 1024
    this.requestTimeoutMs = options.requestTimeoutMs || 60000
    this.entry = options.entry || DEFAULT_ENTRY
    this.extraEnv = options.env || {}
    this.vadOptions = options.vad || null
    this.log = typeof options.log === 'function' ? options.log : () => {}

    this.port = 0
    this.token = ''
    this.child = null
    this.startPromise = null
    this.generation = 0
    /** @type {Set<AbortController>} */
    this.inflight = new Set()
    this.stderrTail = ''
  }

  get url() {
    return `http://127.0.0.1:${this.port}`
  }

  get authorization() {
    return `Bearer ${this.token}`
  }

  /** 起子进程并等就绪；已在跑则直接返回。 */
  async start() {
    if (this.child && this.port > 0) return
    if (this.startPromise) return this.startPromise
    this.startPromise = this.#spawn().finally(() => { this.startPromise = null })
    return this.startPromise
  }

  async #spawn() {
    const token = randomBytes(32).toString('hex')
    const config = {
      sherpaDir: this.sherpaDir,
      modelDir: this.modelDir,
      numThreads: this.numThreads,
      maxAudioBytes: this.maxAudioBytes,
      vad: this.vadOptions,
    }
    const child = spawn(process.execPath, [this.entry, JSON.stringify(config)], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_SPEECH_TOKEN: token, ...this.extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child = child
    this.token = token
    this.stderrTail = ''

    child.stderr.on('data', (chunk) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-STDERR_KEEP)
    })
    child.on('exit', (code, signal) => {
      if (this.child !== child) return
      this.child = null
      this.port = 0
      this.generation += 1
      const reason = new Error(`speech process exited unexpectedly (code=${code} signal=${signal})`)
      for (const ac of this.inflight) ac.abort(reason)
      this.inflight.clear()
      if (this.stderrTail.trim()) this.log('asr-child-stderr ' + this.stderrTail.trim().split('\n').slice(-3).join(' | '))
    })

    const port = await this.#readReady(child)
    if (this.child !== child) {
      // 握手期间就被关了
      try { child.kill('SIGKILL') } catch {}
      throw new Error('speech process exited during startup')
    }
    this.port = port
    this.log(`asr-child-ready pid=${child.pid} port=${port}`)
  }

  #readReady(child) {
    return new Promise((resolve, reject) => {
      let buffer = ''
      const timer = setTimeout(() => {
        cleanup()
        reject(new Error(`speech process not ready within ${this.loadTimeoutMs}ms: ${this.stderrTail.trim().slice(-400)}`))
      }, this.loadTimeoutMs)
      const onData = (chunk) => {
        buffer += chunk.toString('utf8')
        const nl = buffer.indexOf('\n')
        if (nl < 0) return
        const line = buffer.slice(0, nl).trim()
        cleanup()
        let parsed
        try { parsed = JSON.parse(line) } catch {
          reject(new Error(`speech process sent invalid ready line: ${line.slice(0, 200)}`))
          return
        }
        const port = Number(parsed?.port)
        if (!Number.isInteger(port) || port <= 0) {
          reject(new Error(`speech process sent invalid port: ${line.slice(0, 200)}`))
          return
        }
        resolve(port)
      }
      const onExit = (code, signal) => {
        cleanup()
        reject(new Error(`speech process exited before readiness (code=${code} signal=${signal}): ${this.stderrTail.trim().slice(-400)}`))
      }
      const onError = (error) => {
        cleanup()
        reject(error)
      }
      function cleanup() {
        clearTimeout(timer)
        child.stdout.off('data', onData)
        child.off('exit', onExit)
        child.off('error', onError)
        // 就绪之后 stdout 没人消费会让子进程写满管道卡死，这里继续流动丢弃
        child.stdout.resume()
      }
      child.stdout.on('data', onData)
      child.once('exit', onExit)
      child.once('error', onError)
    })
  }

  async #post(path, body, timeoutMs, signal) {
    await this.start()
    const generation = this.generation
    const ac = new AbortController()
    this.inflight.add(ac)
    let res
    try {
      const signals = [ac.signal]
      if (timeoutMs > 0) signals.push(AbortSignal.timeout(timeoutMs))
      if (signal) signals.push(signal)
      res = await fetch(this.url + path, {
        method: 'POST',
        headers: { authorization: this.authorization, 'content-type': 'application/octet-stream' },
        body,
        signal: signals.length > 1 ? AbortSignal.any(signals) : ac.signal,
      })
    } catch (error) {
      const timedOut = error instanceof DOMException && error.name === 'TimeoutError'
      const detail = error?.cause?.code || error?.cause?.message || error?.message || error
      // 任何网络层失败（连接重置 / 拒绝 / 超时 / 主动 abort）都说明这个子进程已经不可信。
      // 立刻把它回收掉，下一次调用才会重新拉起一个干净的进程。
      this.#drop(this.child)
      throw new Error(timedOut
        ? `speech process request timed out: ${detail}`
        : `speech process exited before responding: ${detail}`)
    } finally {
      this.inflight.delete(ac)
    }
    const text = await res.text()
    let payload = {}
    try { payload = text ? JSON.parse(text) : {} } catch {}
    if (!res.ok) {
      const message = payload?.error || text || `HTTP ${res.status}`
      const code = payload?.code || `http-${res.status}`
      throw new Error(`${code}: ${message}`)
    }
    return payload
  }

  #body(samples) {
    if (!(samples instanceof Float32Array)) {
      throw new Error('samples must be a Float32Array')
    }
    return Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength)
  }

  /** 识别一段 16k 单声道浮点采样。 */
  async transcribe(samples, { language = 'auto', signal } = {}) {
    const startedAt = Date.now()
    const payload = await this.#post(`/transcribe?language=${encodeURIComponent(language)}`, this.#body(samples), this.requestTimeoutMs, signal)
    return { text: typeof payload.text === 'string' ? payload.text : '', ms: Date.now() - startedAt }
  }

  /** 开一个流式 VAD 会话；silenceMs >= 60000（按住说话）时子进程会拒绝。 */
  async beginVad({ silenceMs, segmentMinMs, signal } = {}) {
    const payload = await this.#post('/vad/begin', Buffer.from(JSON.stringify({ silenceMs, segmentMinMs }), 'utf8'), 10000, signal)
    if (typeof payload.id !== 'string' || !payload.id) throw new Error('vad session id missing')
    return payload.id
  }

  /** 喂一块采样，拿回 { speech, flush }。 */
  async feedVad(id, samples, { signal } = {}) {
    return this.#post(`/vad/feed?id=${encodeURIComponent(id)}`, this.#body(samples), this.requestTimeoutMs, signal)
  }

  async endVad(id, { signal } = {}) {
    try {
      return await this.#post(`/vad/end?id=${encodeURIComponent(id)}`, Buffer.alloc(0), 5000, signal)
    } catch {
      // 会话已经在子进程里没了，不值得为它报错
      return { ok: true }
    }
  }

  /** 立刻判死并杀掉当前子进程（不等待优雅退出）。 */
  #drop(child) {
    if (child && this.child === child) {
      this.child = null
      this.port = 0
      this.generation += 1
    }
    for (const ac of this.inflight) ac.abort(new Error('speech process dropped'))
    this.inflight.clear()
    if (child && child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL') } catch {}
    }
  }

  /** 回收子进程；重复调用不抛。调用后 port 归 0，下一次请求会重新拉起。 */
  async close() {
    const child = this.child
    this.child = null
    this.port = 0
    this.generation += 1
    for (const ac of this.inflight) ac.abort(new Error('speech process closed'))
    this.inflight.clear()
    if (!child) return
    try { child.stdout?.destroy() } catch {}
    try { child.stderr?.destroy() } catch {}
    if (child.exitCode !== null || child.signalCode !== null) return
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch {}
        resolve()
      }, 3000)
      child.once('exit', () => { clearTimeout(timer); resolve() })
      try { child.kill('SIGTERM') } catch { clearTimeout(timer); resolve() }
    })
  }
}
