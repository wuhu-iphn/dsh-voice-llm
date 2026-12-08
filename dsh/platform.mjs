/**
 * dsh-voice-llm · 平台白名单。
 *
 * sherpa-onnx 的预编译原生包只覆盖下面这几个组合；其它平台去猜路径只会
 * 在运行时炸出看不懂的 ERR_MODULE_NOT_FOUND。不在名单里就早失败、报人话。
 *
 * 名单与宿主 @deepseek-ai/dsh-experimental-speech-to-text-sensevoice/src/runtime.ts:56 保持一致。
 */

/** 官方支持组合：`${process.platform}-${process.arch}` */
export const SUPPORTED_PLATFORMS = Object.freeze([
  'darwin-arm64',
  'darwin-x64',
  'linux-arm64',
  'linux-x64',
  'win32-x64',
])

/** 归一化成 `platform-arch`；任何非字符串输入都变成 `-`，自然不在名单里。 */
export function platformId(platform, arch) {
  return `${typeof platform === 'string' ? platform : ''}-${typeof arch === 'string' ? arch : ''}`
}

export function isSupportedPlatform(platform, arch) {
  return SUPPORTED_PLATFORMS.includes(platformId(platform, arch))
}

/** 不支持就抛错，报错文案与官方一致，宿主日志好对上。 */
export function assertSupportedPlatform(platform, arch) {
  const id = platformId(platform, arch)
  if (!SUPPORTED_PLATFORMS.includes(id)) {
    throw new Error(`Local speech is unavailable for ${id}`)
  }
  return id
}

/** 便捷入口：直接读当前进程。 */
export function assertCurrentPlatform() {
  return assertSupportedPlatform(process.platform, process.arch)
}
