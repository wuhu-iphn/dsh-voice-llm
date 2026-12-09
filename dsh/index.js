/**
 * dsh-voice-llm — 宿主侧语音插件：本地 ASR（sherpa-onnx SenseVoice）→ 大模型整理 → 返回文本。
 *
 * 两条路，共用同一套 ASR 与整理管线：
 *   1. 两段式：自带 client.js 的话筒先插原文（~380ms），整理回来再按 span-CAS 原地替换；
 *   2. 一次调用：注册 llm-follow / llm-fixed 两个 SpeechProvider，供 Remote、桌宠、设置页使用。
 *
 * 前端（client.js）在 conversation.input.right 挂话筒、conversation.input.activity 挂听写/语音消息面板；
 * 宿主侧只提供 /recognize /polish /config /model 四个路由与 Config schema（设置页表单）。
 *
 * 降级原则：
 *   ASR 失败/超时            → 抛错，让 UI 显示失败，绝不返回假文本；
 *   润色全部失败/超时/没配模型 → 回退 ASR 原始文本（宁可慢一点也要有字）；
 *   润色输出长度异常          → 同样回退原文。
 *
 * 延迟预算（2026-12-07 实测，4.34s 中文语音）：
 *   ASR  faster-whisper small 1300-1550ms  →  SenseVoice int8 320ms（换引擎，不是调参）
 *   润色 deepseek-chat 流式首字 ~730ms / 整句 ~1100ms；deepseek-flash 带 thinking 要 2.1-7.4s，
 *        所以 fastModel 固定 deepseek-chat（旧别名，仍在服务端，且不思考）。
 *
 * 提速与正确性四件套：
 *   1. ASR 走 worker 线程（不在主进程阻塞 UI），模型常驻，第二句起不再加载；
 *   2. follow 模式 hedge：把「当前模型」和「快模型」并发发出，谁先出合格结果用谁；
 *   3. polishTimeoutMs 默认 3s；失败的 route 进 120s 冷却，不反复打同一个坏通道；
 *   4. ctx.on('llm/stream', …, { global: true, prepend: true }) —— 不带这两个选项
 *      就收不到别处发起的请求，lastRoute 永远 null，"跟随当前模型"退化成没润色。
 */
import { appendFileSync, createWriteStream, existsSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { ProcessAsr } from './asr-process.mjs'
import { isSupportedPlatform, platformId } from './platform.mjs'
import { normalizeVadOptions } from './vad-decide.mjs'

export const name = 'voice-llm'
export const inject = ['speechToText', 'llm']

/** 默认配置；任何一项缺失都不影响启动。 */
const DEFAULTS = {
  asrMode: 'sensevoice',
  asrModelDir: '',
  asrSherpaDir: '',
  asrNumThreads: 4,
  asrLoadTimeoutMs: 30000,
  asrUrl: 'http://127.0.0.1:9881/asr',
  asrTimeoutMs: 30000,
  asrHttpFallback: true,
  // 前端听写参数：键盘按住说话的按键、断句静音阈值、语音消息可撤销窗口。
  hotkey: 'Control',
  vadSilenceMs: 700,
  // 语音段至少多长才值得切出去上屏（防碎片）。
  vadSegmentMinMs: 320,
  messageAutoSendMs: 4000,
  polish: true,
  // 润色的思考档位。'off' = 关思考（实测首字 214-604ms）；'auto' = 不传，用适配器默认（通常 high，首字 2.0-2.4s）。
  polishEffort: 'off',
  // 第一段（微软式一次性调用）的润色预算：真机润色中位 1067ms，超过 1.2s 就是白等，直接回退原文。
  polishTimeoutMs: 1200,
  // 第二段（两段式插入）的润色预算：原文已经上屏，多等几秒用户无感。
  stage2TimeoutMs: 4000,
  routeCooldownMs: 120000,
  llmProvider: '',
  llmModel: '',
  fastProvider: 'deepseek-official',
  fastModel: 'deepseek-chat',
  hedge: true,
  llmSystem:
    '你是中文语音转写校对助手。用户这段话是语音识别的结果，可能有同音字、错别字、断句错误和语气词。\n' +
    '要求：\n' +
    '1. 输出通顺的书面中文，补全标点，纠正同音字与错别字，按上下文判断该用哪个字。\n' +
    '2. 保留专有名词、产品名、英文缩写（如 GPT、API、DSH）原样，不要意译或改写。\n' +
    '3. 删去"嗯、呃、那个、就是说"等语气词和无意义的重复。\n' +
    '4. 不改变原意，不增删事实信息，不解释，不加引号，不换行，只输出校对后的正文。',
  maxOutputChars: 2000,
  log: true,
}

// 宿主 SpeechToText 的 language 默认值是 'auto'，注册时必须声明，否则
// resolve() 里的 languages.includes(language) 校验会直接拒绝（实测报
// "Speech provider llm-follow does not support language: auto"）。
const LANGUAGES = Object.freeze(['auto', 'zh', 'en'])

const INFO_FOLLOW = Object.freeze({
  id: 'llm-follow',
  name: '大模型语音（跟随当前模型）',
  location: 'cloud',
  languages: LANGUAGES,
})

const INFO_FIXED = Object.freeze({
  id: 'llm-fixed',
  name: '大模型语音（固定模型）',
  location: 'cloud',
  languages: LANGUAGES,
})

/** 'auto'/空 → 'zh'：本机 ASR 只装了中文模型，传 zh 语义最准。 */
function normalizeLanguage(language) {
  const value = typeof language === 'string' ? language.trim().toLowerCase() : ''
  if (!value || value === 'auto') return 'zh'
  return value
}

/** 16kHz mono PCM16 的字节率，用于没有 RIFF 头时估算时长。 */
const FALLBACK_BYTES_PER_SECOND = 32000

/** 日志单文件上限；超了就截断重写，避免无限增长。 */
const LOG_MAX_BYTES = 512 * 1024
/** 思考档位能力缓存 10 分钟；模型清单很少变，缓存期外重新探测一次。 */
const EFFORT_CACHE_MS = 600000

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

/** polishEffort 只接受这三档；'auto' 表示不传 reasoningEffort，交给适配器默认。 */
function normalizeEffort(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (value === 'auto' || value === 'low' || value === 'max') return value
  return 'off'
}

/** 把用户配置与默认值合并，并把数字字段收敛到安全范围。 */
function normalizeConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const pickNumber = (key, min, max) => {
    const value = Number(input[key])
    if (!Number.isFinite(value) || value <= 0) return DEFAULTS[key]
    return Math.min(Math.max(value, min), max)
  }
  const pickString = (key) => (typeof input[key] === 'string' ? input[key].trim() : DEFAULTS[key])
  const pickBool = (key) => (input[key] === undefined ? DEFAULTS[key] : Boolean(input[key]))
  const mode = pickString('asrMode').toLowerCase()
  return {
    asrMode: mode === 'http' ? 'http' : 'sensevoice',
    asrModelDir: pickString('asrModelDir'),
    asrSherpaDir: pickString('asrSherpaDir'),
    asrNumThreads: Math.round(pickNumber('asrNumThreads', 1, 8)),
    asrLoadTimeoutMs: pickNumber('asrLoadTimeoutMs', 1000, 600000),
    asrUrl: pickString('asrUrl') || DEFAULTS.asrUrl,
    asrTimeoutMs: pickNumber('asrTimeoutMs', 1000, 600000),
    asrHttpFallback: pickBool('asrHttpFallback'),
    hotkey: pickString('hotkey') || DEFAULTS.hotkey,
    vadSilenceMs: pickNumber('vadSilenceMs', 200, 5000),
    vadSegmentMinMs: pickNumber('vadSegmentMinMs', 100, 5000),
    messageAutoSendMs: (() => {
      const value = Number(input.messageAutoSendMs)
      if (!Number.isFinite(value) || value < 0) return DEFAULTS.messageAutoSendMs
      return Math.min(Math.round(value), 20000)
    })(),
    polish: pickBool('polish'),
    polishEffort: normalizeEffort(input.polishEffort),
    polishTimeoutMs: pickNumber('polishTimeoutMs', 500, 600000),
    stage2TimeoutMs: pickNumber('stage2TimeoutMs', 500, 600000),
    routeCooldownMs: pickNumber('routeCooldownMs', 0, 3600000),
    llmProvider: pickString('llmProvider'),
    llmModel: pickString('llmModel'),
    fastProvider: pickString('fastProvider'),
    fastModel: pickString('fastModel'),
    hedge: pickBool('hedge'),
    llmSystem: typeof input.llmSystem === 'string' ? input.llmSystem : DEFAULTS.llmSystem,
    maxOutputChars: Math.round(pickNumber('maxOutputChars', 1, 1000000)),
    log: pickBool('log'),
  }
}

/** 组合调用方 signal 与超时 signal；调用方缺失时只用超时。 */
function combineSignals(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs)
  if (!signal) return timeout
  return AbortSignal.any([signal, timeout])
}

/** 读 RIFF/WAVE 的 fmt + data 块，返回 16kHz mono Float32 样本与时长。 */
function decodeWav(audio) {
  const bytes = audio instanceof Uint8Array ? audio : new Uint8Array(audio)
  if (bytes.byteLength >= 44) {
    const tag = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3])
    if (tag === 'RIFF') {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      let offset = 12
      let format = 0
      let channels = 0
      let sampleRate = 0
      let bits = 0
      let dataOffset = -1
      let dataSize = 0
      while (offset + 8 <= bytes.byteLength) {
        const id = String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3])
        const size = view.getUint32(offset + 4, true)
        if (id === 'fmt ' && offset + 24 <= bytes.byteLength) {
          format = view.getUint16(offset + 8, true)
          channels = view.getUint16(offset + 10, true)
          sampleRate = view.getUint32(offset + 12, true)
          bits = view.getUint16(offset + 22, true)
        } else if (id === 'data') {
          dataOffset = offset + 8
          dataSize = Math.min(size, bytes.byteLength - dataOffset)
          break
        }
        offset += 8 + size + (size % 2)
      }
      if (dataOffset >= 0 && channels > 0 && sampleRate > 0) {
        const usable = dataSize - (dataSize % (bits / 8 || 2))
        const bytesPerSample = Math.max(1, bits >> 3)
        const frames = Math.floor(usable / bytesPerSample)
        const mono = new Float32Array(Math.floor(frames / channels))
        for (let frame = 0; frame < mono.length; frame++) {
          let sum = 0
          for (let channel = 0; channel < channels; channel++) {
            const at = dataOffset + (frame * channels + channel) * bytesPerSample
            if (format === 3 && bytesPerSample === 4) sum += view.getFloat32(at, true)
            else if (bytesPerSample === 2) sum += view.getInt16(at, true) / 32768
            else if (bytesPerSample === 4) sum += view.getInt32(at, true) / 2147483648
            else sum += (bytes[at] - 128) / 128
          }
          mono[frame] = sum / channels
        }
        return { samples: resample(mono, sampleRate, 16000), seconds: mono.length / sampleRate }
      }
    }
  }
  // 没有可解析的头：按 16k mono PCM16 裸流处理。
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength - (bytes.byteLength % 2))
  const samples = new Float32Array(view.byteLength >> 1)
  for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true) / 32768
  return { samples, seconds: samples.length / 16000 }
}

/** 线性重采样；采样率一致时原样返回。 */
function resample(samples, from, to) {
  if (from === to || samples.length === 0) return samples
  const ratio = from / to
  const length = Math.max(1, Math.round(samples.length / ratio))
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

/** 保留三位小数，避免把 1.2345678901 这种浮点噪音返回给 UI。 */
function round3(value) {
  return Math.round(value * 1000) / 1000
}

/** 把 audio 转 base64（只用 Node 内置 Buffer）。 */
function toBase64(audio) {
  const bytes = audio instanceof Uint8Array ? audio : new Uint8Array(audio)
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
}

/** 路由的稳定标识，用于去重、冷却与日志。 */
function routeKey(route) {
  return route ? route.provider + '/' + route.model : 'none'
}

function sameRoute(a, b) {
  return Boolean(a && b && a.provider === b.provider && a.model === b.model)
}

/** 把错误压成一行，日志与 UI 都能读。 */
function briefError(error) {
  const message = error && error.message ? error.message : String(error)
  return message.replace(/\s+/g, ' ').slice(0, 200)
}

/** 读请求体并解析 JSON；超限/坏 JSON 抛带 code 的错误，由路由层翻译成 HTTP 状态。 */
function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let settled = false
    let size = 0
    const chunks = []
    const finish = (error, value) => {
      if (settled) return
      settled = true
      if (error) reject(error)
      else resolve(value)
    }
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > maxBytes) {
        finish(Object.assign(new Error('请求体过大（>' + maxBytes + ' 字节）'), { code: 'body-too-large' }))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      const text = Buffer.concat(chunks).toString('utf8')
      if (!text) return finish(null, {})
      try {
        finish(null, JSON.parse(text))
      } catch (error) {
        finish(Object.assign(new Error('请求体不是合法 JSON: ' + briefError(error)), { code: 'bad-json' }))
      }
    })
    req.on('error', (error) => finish(error))
    req.on('aborted', () => finish(Object.assign(new Error('请求被中断'), { code: 'aborted' })))
  })
}

/** 读原始请求体（/vad/feed 传的是裸 Float32，不是 JSON）。 */
function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let settled = false
    let size = 0
    const chunks = []
    const finish = (error, value) => {
      if (settled) return
      settled = true
      if (error) reject(error)
      else resolve(value)
    }
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > maxBytes) {
        finish(Object.assign(new Error('请求体过大（>' + maxBytes + ' 字节）'), { code: 'body-too-large' }))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => finish(null, Buffer.concat(chunks)))
    req.on('error', (error) => finish(error))
    req.on('aborted', () => finish(Object.assign(new Error('请求被中断'), { code: 'aborted' })))
  })
}

/** 找 sherpa-onnx-node 的绝对目录：插件是 symlink，裸 import 解析不到宿主依赖。 */
function resolveSherpaDir(configured) {
  if (configured && existsSync(join(configured, 'package.json'))) return configured
  const resources = typeof process.resourcesPath === 'string' ? process.resourcesPath : ''
  const exeDir = dirname(process.execPath || '')
  const bases = [resources, join(exeDir, 'resources')]
  const candidates = []
  for (const base of bases) {
    if (!base) continue
    for (const leaf of ['app/dsh', 'app.asar.unpacked/dsh', 'app.asar/dsh']) {
      candidates.push(join(base, leaf, 'node_modules', 'sherpa-onnx-node'))
    }
  }
  for (const candidate of candidates) {
    try {
      if (candidate && existsSync(join(candidate, 'package.json'))) return candidate
    } catch {
      /* 路径非法就跳过 */
    }
  }
  return ''
}

/** 找 SenseVoice 模型目录。 */
function resolveModelDir(configured) {
  if (configured) return configured
  return join(dshHome(), 'speech-models', 'sensevoice')
}

/** SenseVoice 模型的三件套；bytes 只用于前端显示进度，实际以 content-length 为准。 */
const MODEL_FILES = Object.freeze([
  { file: 'model.int8.onnx', bytes: 239233841, required: true },
  { file: 'tokens.txt', bytes: 315894, required: true },
  { file: 'silero_vad.onnx', bytes: 1807522, required: true },
])

const MODEL_REPO = 'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17'
const MODEL_MIRRORS = Object.freeze(['https://huggingface.co', 'https://hf-mirror.com'])

/** 模型目录现状：缺哪些、各有多大。前端靠它决定显示"下载"还是"已就绪"。 */
function modelStatus(modelDir) {
  const files = MODEL_FILES.map((entry) => {
    const target = join(modelDir, entry.file)
    let size = 0
    try {
      if (existsSync(target)) size = statSync(target).size
    } catch {
      size = 0
    }
    return { file: entry.file, required: entry.required, bytes: entry.bytes, size, ok: size > 0 }
  })
  const ready = files.filter((f) => f.required).every((f) => f.ok)
  return { dir: modelDir, ready, files }
}

/** 并发 HEAD 探镜像，返回第一个 2xx 的基址；全挂就退回第一个。 */
async function pickMirror() {
  const checks = MODEL_MIRRORS.map(async (base) => {
    const url = base + '/' + MODEL_REPO + '/resolve/main/tokens.txt'
    const response = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(4000) })
    if (!response.ok) throw new Error(String(response.status))
    return base
  })
  try {
    return await Promise.any(checks)
  } catch {
    return MODEL_MIRRORS[0]
  }
}

/**
 * 下载模型到 modelDir，边下边把进度写成 NDJSON 行推给调用方。
 * 先写 .part，校验字节数后 rename，中断不会留下半个 model.int8.onnx。
 */
async function downloadModel(modelDir, base, onEvent, signal) {
  mkdirSync(modelDir, { recursive: true })
  let mirror = base
  if (!mirror) mirror = await pickMirror()
  onEvent({ type: 'start', mirror })
  for (const entry of MODEL_FILES) {
    const target = join(modelDir, entry.file)
    if (existsSync(target) && statSync(target).size > 0) {
      onEvent({ type: 'file-skip', file: entry.file, size: statSync(target).size })
      continue
    }
    // 三件套缺一不可：silero_vad.onnx 现在是听写断句的判据（不再是音量峰值）。
    await fetchOne(mirror, entry, target, onEvent, signal)
  }
  onEvent({ type: 'done', dir: modelDir, status: modelStatus(modelDir) })
}

async function fetchOne(mirror, entry, target, onEvent, signal) {
  const url = mirror + '/' + MODEL_REPO + '/resolve/main/' + entry.file
  const response = await fetch(url, { signal })
  if (!response.ok || !response.body) throw new Error('下载失败 HTTP ' + response.status + ': ' + entry.file)
  const total = Number(response.headers.get('content-length')) || entry.bytes
  const part = target + '.part'
  const sink = createWriteStream(part)
  const reader = response.body.getReader()
  let received = 0
  let lastTick = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      received += value.byteLength
      if (!sink.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength))) {
        await new Promise((resolve) => sink.once('drain', resolve))
      }
      const now = Date.now()
      if (now - lastTick > 250) {
        lastTick = now
        onEvent({ type: 'progress', file: entry.file, received, total })
      }
    }
    await new Promise((resolve, reject) => sink.end((error) => (error ? reject(error) : resolve())))
  } catch (error) {
    sink.destroy()
    try {
      unlinkSync(part)
    } catch {
      /* 本来就没生成 */
    }
    throw error
  }
  if (received === 0) {
    try {
      unlinkSync(part)
    } catch {
      /* ignore */
    }
    throw new Error('下载内容为空: ' + entry.file)
  }
  renameSync(part, target)
  onEvent({ type: 'file-done', file: entry.file, size: received })
}

/**
 * 本地 ASR：独立子进程跑 sherpa-onnx SenseVoice + Silero VAD。
 *
 * 不用 worker_threads 的原因：sherpa-onnx 是原生扩展，段错误会把整个 DSH 主进程带走。
 * 子进程崩了只丢这一句，宿主照活，下次调用自动重新拉起。
 */
class LocalAsr {
  constructor(config, log) {
    this.config = config
    this.logLine = log
    this.modelDir = resolveModelDir(config.asrModelDir)
    this.sherpaDir = ''
    /** @type {ProcessAsr | null} */
    this.proc = null
    this.unsupported = ''
  }

  /** 平台白名单之外直接拒绝，别让用户在猜不到路径的报错里迷路。 */
  supported() {
    if (!isSupportedPlatform(process.platform, process.arch)) {
      this.unsupported = platformId(process.platform, process.arch)
      return false
    }
    this.unsupported = ''
    return true
  }

  #ensure() {
    if (!this.proc) {
      const sherpaDir = resolveSherpaDir(this.config.asrSherpaDir)
      if (!sherpaDir) throw new Error('找不到 sherpa-onnx-node（可用 asrSherpaDir 指定）')
      this.sherpaDir = sherpaDir
      this.proc = new ProcessAsr({
        sherpaDir: this.sherpaDir,
        modelDir: this.modelDir,
        numThreads: this.config.asrNumThreads,
        loadTimeoutMs: this.config.asrLoadTimeoutMs,
        maxAudioBytes: 16 * 1024 * 1024,
        requestTimeoutMs: this.config.asrTimeoutMs,
        vad: normalizeVadOptions({ threads: this.config.asrNumThreads }),
        log: this.logLine,
      })
    }
    return this.proc
  }

  /** 懒启动子进程；模型补下完成后用 reset() 重来。 */
  async start() {
    if (!this.supported()) throw new Error('Local speech is unavailable for ' + this.unsupported)
    if (!existsSync(join(this.modelDir, 'model.int8.onnx')) || !existsSync(join(this.modelDir, 'tokens.txt'))) {
      throw new Error('SenseVoice 模型缺失: ' + this.modelDir)
    }
    await this.#ensure().start()
  }

  /** 丢掉当前子进程，下次调用重新拉起（模型补下完成后用）。 */
  reset() {
    const proc = this.proc
    this.proc = null
    if (proc) proc.close().catch(() => {})
  }

  async run(samples, signal) {
    const out = await this.#ensure().transcribe(samples, { language: 'zh', signal })
    return out.text
  }

  /** 开一个流式 VAD 会话；按住说话（silenceMs 极大）时不建会话。 */
  async beginVad(silenceMs, signal) {
    return this.#ensure().beginVad({ silenceMs, segmentMinMs: this.config.vadSegmentMinMs, signal })
  }

  async feedVad(id, samples, signal) {
    return this.#ensure().feedVad(id, samples, { signal })
  }

  async endVad(id) {
    if (!this.proc) return
    return this.proc.endVad(id)
  }

  async close() {
    const proc = this.proc
    this.proc = null
    if (proc) await proc.close()
  }
}

/** LLM 偶尔会返回「请提供…」这类索要输入的元话语，冒充校对结果；绝不能上屏。 */
export function isMetaReply(text) {
  if (typeof text !== 'string') return false
  return /请(提供|给出|粘贴|发送|输入)|没有(提供|收到)|未(提供|收到)|校对(内容|文本)|以下是?/.test(text)
}

export class VoiceLlm {
  constructor(ctx, config) {
    this.ctx = ctx
    this.config = normalizeConfig(config)
    /** 最近一次真实 LLM 请求的 {provider, model}；llm-follow 用它跟随当前模型。 */
    this.lastRoute = null
    /** llm-fixed 没配模型时只 warn 一次，避免每句都刷日志。 */
    this.warnedFixedRoute = false
    /** 失败过的路由 → 冷却截止时间戳，避免每句都打同一个坏通道。 */
    this.deadRoutes = new Map()
    /** 路由 → 支持的思考档位缓存；resolveModelInfo 首次要 350ms，不能每句都查。 */
    this.effortCache = new Map()
    this.logPath = join(dshHome(), 'logs', 'voice-llm.log')
    this.localAsr = this.config.asrMode === 'sensevoice' ? new LocalAsr(this.config, (line) => this.log(line)) : null
  }

  /** 落盘一行日志；任何异常都吞掉，日志绝不能弄崩识别。 */
  log(line) {
    if (!this.config.log) return
    const text = '[' + new Date().toISOString() + '] ' + line + '\n'
    try {
      mkdirSync(dirname(this.logPath), { recursive: true })
      try {
        if (statSync(this.logPath).size > LOG_MAX_BYTES) writeFileSync(this.logPath, '--- rotated ---\n')
      } catch {
        /* 文件还不存在，正常 */
      }
      appendFileSync(this.logPath, text, 'utf8')
    } catch {
      /* 只读盘 / 没权限 → 放弃写日志 */
    }
  }

  /** apply 时注册中间件：每次真实请求经过时记下路由。 */
  recordRoute(options) {
    if (!options || typeof options.provider !== 'string' || typeof options.model !== 'string') return
    this.lastRoute = { provider: options.provider, model: options.model }
  }

  /** 配置里的固定路由；缺一个字段就返回 null。 */
  routeFromConfig(warn) {
    const provider = this.config.llmProvider
    const model = this.config.llmModel
    if (!provider || !model) {
      if (warn && !this.warnedFixedRoute) {
        this.warnedFixedRoute = true
        console.warn('[voice-llm] llm-fixed 未配置 llmProvider/llmModel，改用 fastProvider/fastModel')
      }
      return null
    }
    return { provider, model }
  }

  /** 本机确定能用的快通路。 */
  fastRoute() {
    const provider = this.config.fastProvider
    const model = this.config.fastModel
    if (!provider || !model) return null
    return { provider, model }
  }

  /** llm-follow：最近一次真实请求 > 快通路 > 配置兜底。 */
  followRoute() {
    if (this.lastRoute) return this.lastRoute
    const fast = this.fastRoute()
    if (fast) return fast
    return this.routeFromConfig(false)
  }

  /** llm-fixed：配置兜底 > 快通路。 */
  fixedRoute() {
    const configured = this.routeFromConfig(true)
    if (configured) return configured
    return this.fastRoute()
  }

  isDead(route) {
    const until = this.deadRoutes.get(routeKey(route))
    if (!until) return false
    if (Date.now() > until) {
      this.deadRoutes.delete(routeKey(route))
      return false
    }
    return true
  }

  markDead(route) {
    if (!route || this.config.routeCooldownMs <= 0) return
    this.deadRoutes.set(routeKey(route), Date.now() + this.config.routeCooldownMs)
  }

  /**
   * 本次识别的润色计划。
   * llm-fixed 只有一条；llm-follow 在 hedge 开且两条路由不同时给两条，并发竞速。
   */
  buildPlan(providerId) {
    if (!this.config.polish || !this.config.llmSystem) return []
    const primary = providerId === 'llm-fixed' ? this.fixedRoute() : this.followRoute()
    const fast = this.fastRoute()
    const usable = []
    if (primary && !this.isDead(primary)) usable.push(primary)
    if (this.config.hedge || !primary) {
      if (fast && !this.isDead(fast) && !usable.some((route) => sameRoute(route, fast))) usable.push(fast)
    }
    return usable
  }

  /** 本地 SenseVoice（独立子进程）识别。 */
  async recognizeLocal(input, signal) {
    const startedAt = Date.now()
    const decoded = decodeWav(input.audio)
    const text = await this.localAsr.run(decoded.samples, signal)
    return { text: typeof text === 'string' ? text.trim() : '', ms: Date.now() - startedAt, seconds: decoded.seconds }
  }

  /** POST 本地 ASR 服务；失败抛出带 HTTP 状态码的错误，绝不返回假文本。 */
  async recognizeHttp(input, signal) {
    const url = this.config.asrUrl
    const audio = input.audio instanceof Uint8Array ? input.audio : new Uint8Array(input.audio)
    const body = JSON.stringify({ audio_b64: toBase64(audio), language: normalizeLanguage(input.language) })
    const timeoutSignal = combineSignals(signal, this.config.asrTimeoutMs)

    let response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: timeoutSignal,
      })
    } catch (error) {
      if (signal && signal.aborted) throw error
      if (error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new Error('[voice-llm] ASR 超时（' + this.config.asrTimeoutMs + 'ms）: ' + url)
      }
      throw new Error(
        '[voice-llm] ASR 请求失败（网络不可达或服务未启动）: ' + url + ': ' + (error && error.message ? error.message : String(error)),
      )
    }

    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new Error(
        '[voice-llm] ASR HTTP ' + response.status + (response.statusText ? ' ' + response.statusText : '') + ': ' + url +
          (detail ? ' - ' + detail.slice(0, 200) : ''),
      )
    }

    let payload
    try {
      payload = await response.json()
    } catch (error) {
      throw new Error(
        '[voice-llm] ASR 返回非 JSON（HTTP ' + response.status + '）: ' + url + ': ' + (error && error.message ? error.message : String(error)),
      )
    }

    if (!payload || payload.ok === false) {
      throw new Error('[voice-llm] ASR 识别失败: ' + ((payload && payload.error) || 'unknown error'))
    }
    return typeof payload.text === 'string' ? payload.text.trim() : ''
  }

  /** ASR 总入口：默认 SenseVoice 进程内，失败按配置回退 HTTP。 */
  async recognizeAsr(input, signal) {
    const seconds = round3(decodeWav(input.audio).seconds)
    if (this.config.asrMode !== 'sensevoice' || !this.localAsr) {
      return { text: await this.recognizeHttp(input, signal), ms: 0, seconds, engine: 'http' }
    }
    const startedAt = Date.now()
    try {
      const result = await this.recognizeLocal(input, signal)
      return { text: result.text, ms: result.ms, seconds: round3(result.seconds), engine: 'sensevoice' }
    } catch (error) {
      this.log('asr-local-fail err=' + briefError(error))
      if (!this.config.asrHttpFallback) throw error
      const text = await this.recognizeHttp(input, signal)
      return { text, ms: Date.now() - startedAt, seconds, engine: 'http-fallback' }
    }
  }

  /**
   * 查某条路由支持哪些思考档位（带缓存）。
   * 不同适配器的可选项不同：deepseek-official 有 off/low/high/max，
   * workbuddy 只有 low/high/max —— 传它不认识的档位会直接抛 UNSUPPORTED_REASONING_EFFORT。
   */
  async capabilities(route) {
    const key = routeKey(route)
    const hit = this.effortCache.get(key)
    if (hit && Date.now() - hit.at < EFFORT_CACHE_MS) return hit.efforts
    let efforts = null
    try {
      if (this.ctx.llm && typeof this.ctx.llm.resolveModelInfo === 'function') {
        const info = await this.ctx.llm.resolveModelInfo(route.provider, route.model)
        if (info && info.reasoning && Array.isArray(info.reasoning.efforts)) {
          efforts = info.reasoning.efforts.map((effort) => effort && effort.id).filter((id) => typeof id === 'string')
        }
      }
    } catch (error) {
      this.log('effort-probe-fail route=' + key + ' err=' + briefError(error))
    }
    this.effortCache.set(key, { at: Date.now(), efforts })
    return efforts
  }

  /**
   * 决定这条路由本次用哪个思考档位。
   * polishEffort='auto' → 不传，交给适配器默认（通常是 high，最慢）。
   * 否则按 off → low → high 的顺序找第一个该路由支持的档；全不支持就返回 undefined。
   */
  async effortFor(route) {
    const wanted = this.config.polishEffort
    if (!wanted || wanted === 'auto') return undefined
    const efforts = await this.capabilities(route)
    if (!efforts) return wanted
    if (efforts.includes(wanted)) return wanted
    for (const candidate of ['off', 'low']) if (efforts.includes(candidate)) return candidate
    return undefined
  }

  /** 单次流式调用，只负责把文本拼出来；失败直接抛。 */
  async streamOnce(rawText, route, signal, effort) {
    // 输出上限跟着原文长度走：润色不会把 30 字变成 2000 字，锁死 1024 只会白等
    // 适配器按 max_tokens 预留。留 1.6 倍余量并兜到 1024。
    const budget = Math.min(1024, Math.max(256, Math.ceil(rawText.length * 1.6) + 128))
    const stream = this.ctx.llm.stream({
      provider: route.provider,
      model: route.model,
      system: this.config.llmSystem,
      messages: [{ role: 'user', content: [{ type: 'text', text: rawText }] }],
      temperature: 0.2,
      maxTokens: budget,
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
      signal,
    })

    let text = ''
    for await (const chunk of stream) {
      if (!chunk || typeof chunk !== 'object') continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        text += chunk.text
      } else if (chunk.type === 'finish' && chunk.reason && chunk.reason.kind === 'error') {
        const failure = chunk.reason.failure
        throw new Error(
          '[voice-llm] LLM 流式失败: ' + ((failure && failure.message) || 'unknown') +
            (failure && failure.status ? ' (HTTP ' + failure.status + ')' : ''),
        )
      }
    }
    return text.trim()
  }

  /**
   * 起一个润色尝试：独立 AbortController + 超时 + 结果校验。
   * 返回的 promise 只在校验通过时 resolve，否则 reject（调用方负责处理）。
   */
  startAttempt(rawText, route, signal, effort, timeoutMs) {
    const controller = new AbortController()
    const bridge = () => controller.abort(signal && signal.reason)
    if (signal) signal.addEventListener('abort', bridge, { once: true })
    const budgetMs = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : this.config.polishTimeoutMs
    const timer = setTimeout(() => controller.abort(new Error('polish timeout')), budgetMs)

    // 超时/取消必须自己兜底：适配器理论上尊重 signal，但只要有一个不尊重，
    // await 流就永远不返回，用户会一直卡住（探针里实测过 60s 不返回）。
    // 所以这里和 abort 事件赛跑，abort 一到立刻判负，绝不等流自己结束。
    let abortReject = () => {}
    const aborted = new Promise((_, reject) => {
      abortReject = reject
      controller.signal.addEventListener(
        'abort',
        () => reject(controller.signal.reason instanceof Error ? controller.signal.reason : new Error('polish aborted')),
        { once: true },
      )
    })
    aborted.catch(() => {})

    const cleanup = () => {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', bridge)
    }

    const work = (async () => {
      const text = await this.streamOnce(rawText, route, controller.signal, effort)
      if (!this.acceptPolished(text, rawText)) {
        throw new Error('输出被丢弃（长度 ' + text.length + '，原文 ' + rawText.length + '）')
      }
      return text
    })()

    const promise = Promise.race([work, aborted]).finally(cleanup)
    promise.catch(() => {})
    // 输掉竞速的那条流不再有人 await，避免未处理的 rejection 噪音。
    work.catch(() => {})

    return { route, promise, abort: (reason) => controller.abort(reason) }
  }

  /** 润色结果是否可信：非空、非元话语、长度在原文 30%~300%、且不超过 maxOutputChars。 */
  acceptPolished(polished, rawText) {
    if (!polished) return false
    if (isMetaReply(polished)) return false
    const length = polished.length
    if (length > this.config.maxOutputChars) return false
    if (length < rawText.length * 0.3) return false
    if (length > rawText.length * 3) return false
    return true
  }

  /**
   * 跑润色计划。
   * @returns {Promise<{text: string, route: object|null, ms: number}>} 全部失败时 text 为空串。
   */
  async runPlan(rawText, plan, signal, timeoutMs) {
    const startedAt = Date.now()
    if (plan.length === 0) return { text: '', route: null, ms: 0 }

    // 思考档位先并行解析（首次每条 0~350ms，之后走 10 分钟缓存），
    // 不要让两条 hedge 分支因为查能力而排队。
    const efforts = await Promise.all(plan.map((route) => this.effortFor(route)))

    if (plan.length === 1) {
      const only = this.startAttempt(rawText, plan[0], signal, efforts[0], timeoutMs)
      try {
        const text = await only.promise
        return { text, route: plan[0], ms: Date.now() - startedAt }
      } catch (error) {
        this.markDead(plan[0])
        this.log('polish-fail route=' + routeKey(plan[0]) + ' err=' + briefError(error))
        return { text: '', route: null, ms: Date.now() - startedAt }
      }
    }

    const handles = plan.map((route, index) => this.startAttempt(rawText, route, signal, efforts[index], timeoutMs))

    // 竞速：谁先给出合格结果用谁；两个都失败才认输。
    const failed = []
    try {
      const winner = await new Promise((resolve, reject) => {
        let pending = handles.length
        for (const handle of handles) {
          handle.promise.then(
            (text) => resolve({ handle, text }),
            (error) => {
              failed.push(routeKey(handle.route) + ':' + briefError(error))
              this.markDead(handle.route)
              pending -= 1
              if (pending === 0) reject(new Error(failed.join(' | ')))
            },
          )
        }
      })
      for (const handle of handles) {
        if (handle !== winner.handle) handle.abort(new Error('hedge loser'))
      }
      return { text: winner.text, route: winner.handle.route, ms: Date.now() - startedAt }
    } catch (error) {
      this.log('polish-fail-all plan=' + plan.map(routeKey).join(',') + ' err=' + briefError(error))
      return { text: '', route: null, ms: Date.now() - startedAt }
    }
  }

  /**
   * 一个 provider 的完整链路。
   * @param {'llm-follow' | 'llm-fixed'} providerId
   */
  async transcribe(providerId, input, signal) {
    const startedAt = Date.now()
    if (signal && signal.aborted) throw (signal.reason || new Error('[voice-llm] 已取消'))

    const plan = this.buildPlan(providerId)
    const planText = plan.length ? plan.map(routeKey).join(',') : 'none'

    const asrStartedAt = Date.now()
    let asr
    try {
      asr = await this.recognizeAsr(input, signal)
    } catch (error) {
      this.log('asr-fail provider=' + providerId + ' plan=' + planText + ' err=' + briefError(error))
      throw error
    }
    const asrMs = Date.now() - asrStartedAt
    const audioSeconds = round3(asr.seconds)
    const rawText = asr.text

    if (!rawText) {
      this.log('empty provider=' + providerId + ' engine=' + asr.engine + ' audioSec=' + audioSeconds + ' asrMs=' + asrMs)
      return { text: '', audioSeconds, inferenceSeconds: round3((Date.now() - startedAt) / 1000) }
    }

    const polished = await this.runPlan(rawText, plan, signal)
    if (signal && signal.aborted) throw (signal.reason || new Error('[voice-llm] 已取消'))

    const final = polished.text || rawText
    this.log(
      'provider=' + providerId +
        ' engine=' + asr.engine +
        ' audioSec=' + audioSeconds +
        ' asrMs=' + asrMs +
        ' asrChars=' + rawText.length +
        ' plan=' + planText +
        ' effort=' + this.config.polishEffort +
        ' winner=' + (polished.text ? routeKey(polished.route) : 'raw') +
        ' polishMs=' + polished.ms +
        ' outChars=' + final.length +
        ' totalMs=' + (Date.now() - startedAt),
    )

    return { text: final, audioSeconds, inferenceSeconds: round3((Date.now() - startedAt) / 1000) }
  }

  /**
   * 第一段：只做 ASR，不润色。
   * 客户端两段式插入的起点——先把识别原文上屏（~380ms），用户立刻看到字。
   */
  async recognizeOnly(input, signal) {
    const startedAt = Date.now()
    const asr = await this.recognizeAsr(input, signal)
    const asrMs = Date.now() - startedAt
    const audioSeconds = round3(asr.seconds)
    this.log(
      'stage1 engine=' + asr.engine +
        ' audioSec=' + audioSeconds +
        ' asrMs=' + asrMs +
        ' chars=' + asr.text.length,
    )
    return { text: asr.text, audioSeconds, asrMs }
  }

  /**
   * 第二段：只做润色。
   * 原文已经在输入框里了，所以超时预算给到 stage2TimeoutMs（默认 4s），等久一点用户无感。
   */
  async polishOnly(rawText, providerId, signal, timeoutMs) {
    const startedAt = Date.now()
    const effective = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : this.config.stage2TimeoutMs
    if (!rawText || !this.config.polish || !this.config.llmSystem) {
      return { text: '', route: null, ms: 0 }
    }
    // 短句润色无收益，且模型容易回「请提供…」元话语；原文直接上屏。
    if (rawText.length <= 8) return { text: '', route: null, ms: 0 }
    const plan = this.buildPlan(providerId === 'llm-fixed' ? 'llm-fixed' : 'llm-follow')
    if (plan.length === 0) return { text: '', route: null, ms: 0 }
    const polished = await this.runPlan(rawText, plan, signal, effective)
    this.log(
      'stage2 plan=' + plan.map(routeKey).join(',') +
        ' effort=' + this.config.polishEffort +
        ' budget=' + effective +
        ' winner=' + (polished.text ? routeKey(polished.route) : 'raw') +
        ' inChars=' + rawText.length +
        ' outChars=' + polished.text.length +
        ' polishMs=' + polished.ms,
    )
    return polished
  }
}

/**
 * 注册两个 SpeechProvider。
 * @param ctx - 宿主上下文（需要 speechToText / llm 服务）。
 * @param config - 插件配置，见 cordis.patch.yml。
 */
export function apply(ctx, config) {
  const engine = new VoiceLlm(ctx, config)

  // 平台白名单：sherpa-onnx 只在这五个组合上有预编译产物，其它平台直接说人话。
  const platformOk = engine.localAsr ? engine.localAsr.supported() : true
  if (engine.localAsr && !platformOk) {
    const message = 'Local speech is unavailable for ' + engine.localAsr.unsupported
    engine.log('asr-unsupported ' + message)
    console.warn('[voice-llm] ' + message)
  }

  // 预热：先把 SenseVoice 子进程拉起来（~900ms），别让第一句替用户等。
  if (engine.localAsr && platformOk) {
    engine.localAsr.start().catch((error) => {
      engine.log('asr-preload-fail err=' + briefError(error))
    })
  }

  ctx.effect(() => {
    // global + prepend：必须带，否则收不到别处发起的 llm/stream，
    // lastRoute 永远 null，跟随模式就永远没有路由可跟（2026-12-07 实测的"没润色"根因）。
    const offRoute = ctx.on(
      'llm/stream',
      (options, next) => {
        engine.recordRoute(options)
        return next()
      },
      { global: true, prepend: true },
    )
    return () => {
      if (typeof offRoute === 'function') offRoute()
    }
  })

  // 两段式插入的 HTTP 入口：客户端自己录音，先拿原文上屏，再拿润色结果原地替换。
  // 不走 Remote 是因为 @deepseek-ai/dsh-experimental-api-speech-to-text 只暴露
  // 一个 transcribe()，一次只能返回一份文本，没法"先原文后润色"。
  const ROUTE_PREFIX = '/dsh-voice-llm'
  const MAX_BODY = 8 * 1024 * 1024

  const sendJson = (res, status, payload) => {
    if (res.writableEnded) return
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    res.statusCode = status
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.setHeader('content-length', String(body.length))
    res.end(body)
  }

  /** GET /model：模型目录现状。POST /model/download：NDJSON 流式下载进度。 */
  const handleModelRoute = async (req, res) => {
    const modelDir = engine.localAsr ? engine.localAsr.modelDir : resolveModelDir(engine.config.asrModelDir)
    if (req.method === 'GET') return sendJson(res, 200, { ok: true, ...modelStatus(modelDir) })
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只接受 GET/POST' })
    if (!engine.localAsr) return sendJson(res, 400, { ok: false, error: 'asrMode 不是 sensevoice，无需下载模型' })
    const abort = new AbortController()
    res.on('close', () => abort.abort(new Error('客户端断开')))
    res.statusCode = 200
    res.setHeader('content-type', 'application/x-ndjson; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    const emit = (event) => {
      if (res.writableEnded) return
      res.write(JSON.stringify(event) + '\n')
    }
    try {
      let body = {}
      try {
        body = await readJsonBody(req, 64 * 1024)
      } catch {
        body = {}
      }
      await downloadModel(modelDir, typeof body.mirror === 'string' ? body.mirror : '', emit, abort.signal)
      engine.localAsr.reset()
      engine.localAsr.start().catch((error) => engine.log('asr-reload-fail err=' + briefError(error)))
    } catch (error) {
      if (!abort.signal.aborted) emit({ type: 'error', error: briefError(error) })
      engine.log('model-download-fail err=' + briefError(error))
    } finally {
      if (!res.writableEnded) res.end()
    }
  }

  /** GET /config：客户端要的那几个设置项（按键、断句阈值、发送窗口、模型状态）。 */
  const handleConfigRoute = (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: '只接受 GET' })
    const modelDir = engine.localAsr ? engine.localAsr.modelDir : resolveModelDir(engine.config.asrModelDir)
    const status = modelStatus(modelDir)
    return sendJson(res, 200, {
      ok: true,
      hotkey: engine.config.hotkey,
      vadSilenceMs: engine.config.vadSilenceMs,
      messageAutoSendMs: engine.config.messageAutoSendMs,
      polish: engine.config.polish,
      polishEffort: engine.config.polishEffort,
      stage2TimeoutMs: engine.config.stage2TimeoutMs,
      asrMode: engine.config.asrMode,
      vadSegmentMinMs: engine.config.vadSegmentMinMs,
      modelReady: status.ready === true,
      modelDir: status.dir,
      modelFiles: status.files,
      // VAD 可用 = 本地模式 + 平台在白名单里 + silero_vad.onnx 已就位。
      // 前端据此决定用 Silero 判句还是回退到音量峰值。
      vadReady: Boolean(engine.localAsr) && platformOk && status.files.some((f) => f.file === 'silero_vad.onnx' && f.ok),
    })
  }

  /**
   * Silero VAD 流式判句：client.js 每录到一块就 POST /vad/feed，拿回 { speech, flush }。
   * 会话状态（说了多久、静音多久）全在子进程里，前端只是个转发。
   * 这样切句判据从"音量峰值"换成神经网络，句内换气不再被误切成碎片。
   */
  const handleVadRoute = async (req, res, path) => {
    if (!engine.localAsr) return sendJson(res, 400, { ok: false, error: 'asrMode 不是 sensevoice，无本地 VAD' })
    const query = new URL(req.url, 'http://127.0.0.1').searchParams
    try {
      if (path === ROUTE_PREFIX + '/vad/begin') {
        const body = await readJsonBody(req, 64 * 1024).catch(() => ({}))
        const silenceMs = Number(body.silenceMs)
        if (!Number.isFinite(silenceMs) || silenceMs >= 60000) {
          return sendJson(res, 200, { ok: true, disabled: true })
        }
        const id = await engine.localAsr.beginVad(silenceMs)
        return sendJson(res, 200, { ok: true, id })
      }
      if (path === ROUTE_PREFIX + '/vad/feed') {
        const id = query.get('id') || ''
        if (!id) return sendJson(res, 400, { ok: false, error: '缺少 id' })
        const raw = await readRawBody(req, MAX_BODY)
        if (raw.length === 0 || raw.length % 4 !== 0) {
          return sendJson(res, 400, { ok: false, error: 'body 必须是裸 Float32（16k 单声道）' })
        }
        const samples = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength))
        const out = await engine.localAsr.feedVad(id, samples)
        // discard：整段都是杂音/空白，子进程已经把缓冲区清了，前端跟着丢音频就行，别送 ASR
        return sendJson(res, 200, {
          ok: true,
          speech: out.speech === true,
          flush: out.flush === true,
          discard: out.discard === true,
        })
      }
      if (path === ROUTE_PREFIX + '/vad/end') {
        await engine.localAsr.endVad(query.get('id') || '')
        return sendJson(res, 200, { ok: true })
      }
      return sendJson(res, 404, { ok: false, error: '未知 VAD 端点: ' + path })
    } catch (error) {
      engine.log('vad-fail url=' + req.url + ' err=' + briefError(error))
      return sendJson(res, 502, { ok: false, error: briefError(error) })
    }
  }

  const handleRoute = async (req, res) => {
    const path = String(req.url || '').split('?')[0]
    if (path === ROUTE_PREFIX + '/config') return handleConfigRoute(req, res)
    if (path === ROUTE_PREFIX + '/model' || path === ROUTE_PREFIX + '/model/download') {
      return handleModelRoute(req, res)
    }
    if (path.startsWith(ROUTE_PREFIX + '/vad/')) return handleVadRoute(req, res, path)
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只接受 POST' })
    const abort = new AbortController()
    const onClose = () => abort.abort(new Error('客户端断开'))
    res.on('close', onClose)

    let body
    try {
      body = await readJsonBody(req, MAX_BODY)
    } catch (error) {
      res.off('close', onClose)
      return sendJson(res, error && error.code === 'body-too-large' ? 413 : 400, { ok: false, error: briefError(error) })
    }

    const providerId = body.providerId === 'llm-fixed' ? 'llm-fixed' : 'llm-follow'
    try {
      if (path === ROUTE_PREFIX + '/recognize') {
        const audioBase64 = typeof body.audioBase64 === 'string' ? body.audioBase64 : ''
        if (!audioBase64) return sendJson(res, 400, { ok: false, error: '缺少 audioBase64' })
        const audio = new Uint8Array(Buffer.from(audioBase64, 'base64'))
        if (audio.byteLength === 0) return sendJson(res, 400, { ok: false, error: 'audioBase64 解码为空' })
        const result = await engine.recognizeOnly({ audio, language: body.language }, abort.signal)
        return sendJson(res, 200, { ok: true, text: result.text, audioSeconds: result.audioSeconds, asrMs: result.asrMs })
      }

      if (path === ROUTE_PREFIX + '/polish') {
        const text = typeof body.text === 'string' ? body.text : ''
        if (!text) return sendJson(res, 400, { ok: false, error: '缺少 text' })
        const timeoutMs = Number(body.timeoutMs)
        const result = await engine.polishOnly(text, providerId, abort.signal, Number.isFinite(timeoutMs) ? timeoutMs : undefined)
        return sendJson(res, 200, {
          ok: true,
          text: result.text,
          route: result.route ? routeKey(result.route) : null,
          ms: result.ms,
        })
      }

      return sendJson(res, 404, { ok: false, error: '未知端点: ' + path })
    } catch (error) {
      const message = briefError(error)
      if (abort.signal.aborted) return
      engine.log('http-fail url=' + req.url + ' err=' + message)
      return sendJson(res, 502, { ok: false, error: message })
    } finally {
      res.off('close', onClose)
    }
  }

  ctx.effect(() => {
    try {
      return ctx.inject(['webServer'], (child) =>
        child.effect(
          () => child.webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, handler: handleRoute }),
          'voice-llm: 两段式插入路由',
        ),
      )
    } catch (error) {
      console.warn('[voice-llm] webServer 不可用，两段式插入关闭:', error)
      return () => {}
    }
  })

  ctx.effect(() => {
    const disposeFollow = ctx.speechToText.register({
      info: INFO_FOLLOW,
      transcribe: (input, signal) => engine.transcribe('llm-follow', input, signal),
    })
    console.log('[voice-llm] provider registered: llm-follow')

    const disposeFixed = ctx.speechToText.register({
      info: INFO_FIXED,
      transcribe: (input, signal) => engine.transcribe('llm-fixed', input, signal),
    })
    console.log('[voice-llm] provider registered: llm-fixed')

    console.log('[voice-llm] log file: ' + engine.logPath)

    return async () => {
      if (engine.localAsr) await engine.localAsr.close()
      await Promise.resolve(disposeFollow()).catch((error) => console.warn('[voice-llm] 注销 llm-follow 失败:', error))
      await Promise.resolve(disposeFixed()).catch((error) => console.warn('[voice-llm] 注销 llm-fixed 失败:', error))
    }
  })
}

/* ─────────────────────────── 设置页 schema ─────────────────────────── */

/**
 * 零依赖手写 Config schema：既要被 cordis 校验（'~standard'.validate），
 * 又要被 dsh-settings 自动生成表单（toJSON 产出 schemastery 能吃的 refs 文档）。
 * 只有标了 meta.volatile 的字段才会出现在设置页——这是 dsh-settings 的硬规则。
 */
const strField = (meta) => ({ type: 'string', meta })
const numField = (meta) => ({ type: 'number', meta })
const boolField = (meta) => ({ type: 'boolean', meta })

const CONFIG_SPEC = {
  type: 'object',
  meta: {},
  dict: {
    hotkey: strField({
      default: 'Control',
      volatile: true,
      description: '键盘按住说话：按住这个键录音，松开发送，Esc 丢弃（如 Control / Alt / F9）',
    }),
    vadSilenceMs: numField({
      default: 700,
      min: 200,
      max: 5000,
      step: 50,
      volatile: true,
      description: '听写断句静音阈值（毫秒）：停顿超过它就切一句并上屏',
    }),
    vadSegmentMinMs: numField({
      default: 320,
      min: 100,
      max: 5000,
      step: 50,
      volatile: true,
      description: '听写防碎片：一段语音至少这么长（毫秒）才值得切出去上屏',
    }),
    messageAutoSendMs: numField({
      default: 4000,
      min: 0,
      max: 20000,
      step: 500,
      volatile: true,
      description: '语音消息自动发送前的可撤销窗口（毫秒），0 = 不自动发送',
    }),
    asrMode: strField({
      default: 'sensevoice',
      volatile: true,
      description: '识别引擎：sensevoice = 进程内本地模型；http = 转发到 asrUrl',
    }),
    asrModelDir: strField({
      default: '',
      volatile: true,
      description: 'SenseVoice 模型目录，留空用 ~/.dsh/speech-models/sensevoice',
    }),
    asrNumThreads: numField({ default: 4, min: 1, max: 8, step: 1, volatile: true, description: '本地识别线程数' }),
    polish: boolField({ default: true, volatile: true, description: '是否用大模型润色（关掉就只上原文）' }),
    polishEffort: strField({
      default: 'off',
      volatile: true,
      description: '润色思考档位：off（最快）/ low / auto（交给适配器默认）',
    }),
    polishTimeoutMs: numField({
      default: 1200,
      min: 500,
      max: 600000,
      step: 100,
      volatile: true,
      description: '第一段润色预算（毫秒），超时直接用原文',
    }),
    stage2TimeoutMs: numField({
      default: 4000,
      min: 500,
      max: 600000,
      step: 100,
      volatile: true,
      description: '两段式插入的润色预算（毫秒），原文已上屏，可以多等',
    }),
    fastProvider: strField({ default: 'deepseek-official', volatile: true, description: '快模型 provider（hedge 竞速用）' }),
    fastModel: strField({ default: 'deepseek-chat', volatile: true, description: '快模型 model（hedge 竞速用）' }),
    maxOutputChars: numField({
      default: 2000,
      min: 1,
      max: 1000000,
      step: 1,
      volatile: true,
      description: '润色输出长度上限',
    }),
    log: boolField({ default: true, volatile: true, description: '写 ~/.dsh/logs/voice-llm.log 诊断日志' }),
  },
}

/** 摊平成 schemastery 的 {uid, refs} 文档（每次深拷贝，别让 walk 污染原树）。 */
function toRefsDocument(spec) {
  const refs = {}
  let next = 0
  const walk = (node) => {
    const uid = next++
    const out = { type: node.type, meta: { ...(node.meta || {}) } }
    if (node.dict) {
      out.dict = {}
      for (const key of Object.keys(node.dict)) out.dict[key] = walk(node.dict[key])
    }
    refs[uid] = out
    return uid
  }
  const rootUid = walk(spec)
  return { uid: rootUid, refs }
}

/** 按 spec 校验并补默认值；未知键原样保留（forward-compat）。 */
function validateAgainst(spec, raw, path, issues) {
  const input = raw === undefined || raw === null ? {} : raw
  if (spec.type === 'object') {
    if (typeof input !== 'object' || Array.isArray(input)) {
      issues.push({ message: '$ 必须是对象', path: [] })
      return {}
    }
    const out = { ...input }
    for (const key of Object.keys(spec.dict)) {
      const child = spec.dict[key]
      const value = input[key]
      if (value === undefined) {
        if (child.meta && child.meta.default !== undefined) out[key] = child.meta.default
        continue
      }
      out[key] = validateAgainst(child, value, path ? path + '.' + key : key, issues)
    }
    return out
  }
  if (spec.type === 'number') {
    const fallback = spec.meta && spec.meta.default !== undefined ? spec.meta.default : 0
    if (typeof input !== 'number' || !Number.isFinite(input)) {
      issues.push({ message: '$.' + path + ' expected number but got ' + String(input), path: [path] })
      return fallback
    }
    const min = spec.meta && typeof spec.meta.min === 'number' ? spec.meta.min : null
    const max = spec.meta && typeof spec.meta.max === 'number' ? spec.meta.max : null
    // 越界只夹紧不报错：配置文件里写大了不该让整个插件起不来。
    if (min !== null && input < min) return min
    if (max !== null && input > max) return max
    return input
  }
  if (spec.type === 'boolean') {
    if (typeof input !== 'boolean') {
      issues.push({ message: '$.' + path + ' expected boolean but got ' + String(input), path: [path] })
      return spec.meta && spec.meta.default !== undefined ? spec.meta.default : false
    }
    return input
  }
  if (typeof input !== 'string') {
    issues.push({ message: '$.' + path + ' expected string but got ' + String(input), path: [path] })
    return spec.meta && spec.meta.default !== undefined ? spec.meta.default : ''
  }
  return input
}

/**
 * 把 CONFIG_SPEC 的一个节点包成 dsh-settings 能直接消费的形状。
 * 必须同时给 type / meta / dict / toJSON 四个成员：dsh-settings 的 volatileForm()
 * 第一行就是 schema.meta.volatile，schema() 又只认 'toJSON' in schema。
 * 只给 toJSON 会让 settings.describe() 抛 TypeError，
 * 进而让 desktop welcome 的 RPC 失败、主进程直接崩（0.5.0 就是这么炸的）。
 * toJSON 每次返回全新深拷贝：plainSchema() 会 new z(doc) 然后 walk 改 meta，
 * 复用同一份文档会被 walk 污染。
 */
function toSchemaNode(spec) {
  const node = {
    type: spec.type,
    meta: { ...(spec.meta || {}) },
    toJSON() {
      return JSON.parse(JSON.stringify(toRefsDocument(spec)))
    },
  }
  if (spec.dict) {
    node.dict = {}
    for (const key of Object.keys(spec.dict)) node.dict[key] = toSchemaNode(spec.dict[key])
  }
  return node
}

/** 插件配置 schema：cordis 用它校验（'~standard'），dsh-settings 用它生成设置页（type/meta/dict/toJSON）。 */
export const Config = toSchemaNode(CONFIG_SPEC)

Object.defineProperty(Config, '~standard', {
  value: {
    version: 1,
    vendor: 'dsh-voice-llm',
    validate(raw) {
      const issues = []
      const value = validateAgainst(CONFIG_SPEC, raw, '', issues)
      if (issues.length > 0) return { issues }
      return { value }
    },
  },
})
