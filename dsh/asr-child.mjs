/**
 * dsh-voice-llm · 语音子进程入口（由 asr-process.mjs 拉起）。
 *
 * 职责：加载 sherpa-onnx，提供 SenseVoice 识别 + Silero VAD 流式判句，
 * 在 127.0.0.1 的随机端口上开 HTTP 服务，然后往 stdout 写一行 {"port":N}。
 *
 * 进程一启动就把 DSH_SPEECH_TOKEN 从 env 里删掉，避免被别的模块读到。
 */
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { startSpeechServer } from './speech-server.mjs'
import { normalizeVadOptions, VAD_DEFAULTS } from './vad-decide.mjs'

const config = JSON.parse(process.argv[2] || '{}')
const token = process.env.DSH_SPEECH_TOKEN
delete process.env.DSH_SPEECH_TOKEN

const SAMPLE_RATE = VAD_DEFAULTS.sampleRate
const WINDOW = VAD_DEFAULTS.windowSize

function loadSherpa(dir) {
  return createRequire(join(dir, 'package.json'))(dir)
}

const sherpaDir = config.sherpaDir
const modelDir = config.modelDir
if (!sherpaDir || !existsSync(join(sherpaDir, 'package.json'))) {
  process.stderr.write('sherpa-onnx-node not found: ' + String(sherpaDir) + '\n', () => process.exit(1))
}
const model = join(modelDir, 'model.int8.onnx')
const tokens = join(modelDir, 'tokens.txt')
const vadModel = join(modelDir, 'silero_vad.onnx')
if (!existsSync(model) || !existsSync(tokens)) {
  process.stderr.write('sensevoice model missing in ' + String(modelDir) + '\n', () => process.exit(1))
}
if (!existsSync(vadModel)) {
  process.stderr.write('silero_vad.onnx missing in ' + String(modelDir) + '\n', () => process.exit(1))
}

const startedAt = Date.now()
const sherpa = loadSherpa(sherpaDir)
const numThreads = Number(config.numThreads) || 4

const nativeConfig = {
  featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
  modelConfig: {
    senseVoice: { model, language: 'auto', useInverseTextNormalization: 1 },
    tokens,
    numThreads,
    provider: 'cpu',
    debug: 0,
  },
}
const recognizer = new sherpa.OfflineRecognizer(nativeConfig)

const vadOptions = normalizeVadOptions(config.vad || {})
const detector = new sherpa.Vad({
  sileroVad: {
    model: vadModel,
    threshold: vadOptions.threshold,
    minSilenceDuration: vadOptions.minSilenceSeconds,
    minSpeechDuration: vadOptions.minSpeechSeconds,
    maxSpeechDuration: vadOptions.segmentSeconds,
    windowSize: WINDOW,
  },
  sampleRate: SAMPLE_RATE,
  numThreads,
  provider: 'cpu',
  debug: 0,
}, vadOptions.segmentSeconds + vadOptions.minSilenceSeconds + 1)

const transcriber = {
  transcribe(samples, { language = 'auto' } = {}) {
    recognizer.setConfig({
      ...nativeConfig,
      modelConfig: { ...nativeConfig.modelConfig, senseVoice: { ...nativeConfig.modelConfig.senseVoice, language } },
    })
    const stream = recognizer.createStream()
    stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples })
    recognizer.decode(stream)
    const result = recognizer.getResult(stream)
    return { text: typeof result?.text === 'string' ? result.text : String(result?.text ?? '') }
  },
}

let carry = new Float32Array(0)

function drain() {
  while (!detector.isEmpty()) detector.pop()
}

const vad = {
  reset() {
    detector.reset()
    carry = new Float32Array(0)
  },
  feed(samples) {
    let voicedWindows = 0
    let quietWindows = 0
    let speech = false
    let buffer = carry.length ? Float32Array.from([...carry, ...samples]) : samples
    for (let offset = 0; offset + WINDOW <= buffer.length; offset += WINDOW) {
      detector.acceptWaveform(buffer.subarray(offset, offset + WINDOW))
      if (detector.isDetected()) {
        speech = true
        voicedWindows += 1
      } else {
        quietWindows += 1
      }
      drain()
    }
    const consumed = Math.floor(buffer.length / WINDOW) * WINDOW
    carry = buffer.slice(consumed)
    const windowMs = (WINDOW / SAMPLE_RATE) * 1000
    return { speech, voicedMs: voicedWindows * windowMs, quietMs: quietWindows * windowMs }
  },
}

const server = await startSpeechServer({
  token,
  maxAudioBytes: Number(config.maxAudioBytes) || 8 * 1024 * 1024,
  transcriber,
  vad,
})

process.stdout.write(JSON.stringify({ port: server.port, loadMs: Date.now() - startedAt }) + '\n')
process.on('SIGTERM', () => { server.close().then(() => process.exit(0)) })
process.on('SIGINT', () => { server.close().then(() => process.exit(0)) })
