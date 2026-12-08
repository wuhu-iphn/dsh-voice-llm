/**
 * dsh-voice-llm · 切句决策（纯函数，无副作用，方便 node --test 直接测）。
 *
 * 判据从「音量峰值」换成 Silero VAD 之后，前端不再自己数采样：
 *   子进程持有 sherpa.Vad 流式会话，每 feed 一块采样就回 { speech, flush }。
 * 本文件只负责两件事：
 *   1. 把外部配置夹到合法区间（normalizeVadOptions）；
 *   2. 决定「现在该不该把缓冲区切出去」（decideFlush）。
 *
 * 为什么按采样时长而不是墙上时钟：音频是按块喂进来的，VAD 已经逐块给出
 * 「这块是不是语音」，那么「静音多久」「说了多久」直接用块时长累加即可，
 * 既精确又可复现（不受主进程卡顿影响）。
 *
 * 参数默认值与官方 inference.ts 对齐（threshold 0.5 / minSilence 0.7s /
 * minSpeech 0.25s / segment 30s / windowSize 512）。
 */

/** VAD 构造参数默认值。sampleRate/windowSize 是 sherpa 的硬约束，不要动。 */
export const VAD_DEFAULTS = Object.freeze({
  sampleRate: 16000,
  windowSize: 512,
  threshold: 0.5,
  minSilenceSeconds: 0.7,
  minSpeechSeconds: 0.25,
  segmentSeconds: 30,
  onsetPaddingSeconds: 0.3,
  threads: 4,
})

const RANGES = {
  threshold: [0.05, 0.95],
  minSilenceSeconds: [0.1, 5],
  minSpeechSeconds: [0.05, 5],
  segmentSeconds: [1, 60],
  onsetPaddingSeconds: [0, 2],
  threads: [1, 8],
}

function clampNumber(value, key) {
  const [low, high] = RANGES[key]
  if (typeof value !== 'number' || !Number.isFinite(value)) return VAD_DEFAULTS[key]
  if (value < low) return low
  if (value > high) return high
  return value
}

/** 把任意输入（含 undefined / 字符串 / null）归一成合法 VAD 参数。 */
export function normalizeVadOptions(input) {
  const src = input && typeof input === 'object' ? input : {}
  const out = {}
  for (const key of Object.keys(VAD_DEFAULTS)) {
    out[key] = key in RANGES ? clampNumber(src[key], key) : VAD_DEFAULTS[key]
  }
  return out
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v)

/**
 * 语音占比下限：本段累计的语音时长至少要占段总时长的这么多，才算「一句话」。
 *
 * 为什么需要它：静音/杂音段（空调、风扇、键盘声）偶尔会被 VAD 判出几百毫秒语音，
 * 旧判据只看「静音够久 + 语音够 320ms」就会把整段杂音当一句话 flush 出去，
 * ASR 于是返回 1~3 个字的垃圾（日志里 audioSec=3.7~4.8 → chars=1~3 就是这个）。
 * 0.15 的含义：4 秒里至少要有 0.6 秒是真语音才值得送识别。
 */
export const DENSITY_MIN = 0.15

/**
 * 决定此刻是否切句。
 *
 * @param {object} state
 * @param {boolean} state.speech       这一块采样里 VAD 有没有判出语音
 * @param {number}  state.voicedMs     本段已累计的语音时长
 * @param {number}  state.quietMs      距上一块语音以来累计的静音时长
 * @param {number}  state.silenceMs    静音多久算一句结束
 * @param {number}  state.segmentMinMs 语音段至少多长才值得切（防碎片）
 * @returns {boolean}
 */
export function decideFlush(state) {
  const s = state && typeof state === 'object' ? state : {}
  if (s.speech === true) return false
  if (![s.voicedMs, s.quietMs, s.silenceMs].every(isNum)) return false
  // 按住说话模式：silenceMs 给到 60000 以上视为「不自动切句」
  if (s.silenceMs >= 60000) return false
  if (s.quietMs <= s.silenceMs) return false
  const segmentMinMs = isNum(s.segmentMinMs) ? s.segmentMinMs : 0
  // 一句都没说（voicedMs = 0）就不切，否则缓冲区里只有静音
  return s.voicedMs > 0 && s.voicedMs >= segmentMinMs
}

/**
 * decideFlush 的超集：除了「该不该切」，还要区分「这一段到底是不是人话」。
 *
 * @param {object} state 同 decideFlush，另加：
 * @param {number} [state.totalMs] 本段自上次切句以来累计喂进去的总时长（语音 + 静音）。
 *                                 缺省时退化成 decideFlush 的旧判据，绝不误丢。
 * @returns {'hold'|'flush'|'discard'}
 *   hold    —— 继续录
 *   flush   —— 切出去送识别
 *   discard —— 这段是杂音/空白，缓冲区直接清空，不送识别
 */
export function decideSegment(state) {
  const s = state && typeof state === 'object' ? state : {}
  // 还在说话 / 静音没到阈值 / 按住说话：一律继续录
  if (s.speech === true) return 'hold'
  if (![s.voicedMs, s.quietMs, s.silenceMs].every(isNum)) return 'hold'
  if (s.silenceMs >= 60000) return 'hold'
  if (s.quietMs <= s.silenceMs) return 'hold'
  const segmentMinMs = isNum(s.segmentMinMs) ? s.segmentMinMs : 0
  const voicedOk = s.voicedMs > 0 && s.voicedMs >= segmentMinMs
  // 没有总时长就沿用旧判据：只认「够长就切」，不引入新的丢弃行为
  if (!isNum(s.totalMs)) return voicedOk ? 'flush' : 'hold'
  // 脏数据（总时长比语音还短）说明计数不同步，宁可继续录也不要误丢
  if (s.totalMs < s.voicedMs) return 'hold'
  // 一句都没说：缓冲区里全是静音/杂音，扔掉
  if (s.voicedMs <= 0) return 'discard'
  if (!voicedOk) return 'hold'
  // 语音占比过低：4 秒里只有 300ms 被判成语音 = 杂音，不值得送 ASR
  if (s.voicedMs / s.totalMs < DENSITY_MIN) return 'discard'
  return 'flush'
}
