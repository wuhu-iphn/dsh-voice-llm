# dsh-voice-llm — host side

DSH 宿主侧语音插件：**独立子进程 SenseVoice ASR** → **大模型整理** → 文本回填输入框。

两条路：
- **两段式（默认）**：自带 `client.js`，先插 ASR 原文（~380ms），整理回来再原地替换（span-CAS 保护，你改过草稿就不覆盖）。
- **一次调用**：注册 `llm-follow` / `llm-fixed` 两个 `SpeechProvider`，供 Remote、桌宠、设置页使用。

三种说话方式（都在 `client.js` 里，宿主侧只提供路由与配置）：
按住说话（按钮或 `hotkey`）、听写（按 `vadSilenceMs` 停顿切句上屏）、语音消息（停手后 `messageAutoSendMs` 撤销窗口再发送）。

## 为什么是这套

| 环节 | 旧实现 | 现在 | 实测 |
|---|---|---|---|
| ASR 引擎 | faster-whisper small / CPU int8（HTTP 9881） | sherpa-onnx **SenseVoice int8**，独立子进程 + loopback HTTP | 1300–1550ms → **热 150–240ms**，冷启动 876–1150ms；同音错字也更少 |
| ASR 隔离 | worker 线程：原生段错误会带走整个 DSH 主进程 | `node:child_process` 子进程 + 64 位 hex bearer token，崩了只丢这一句 | 手动 `SIGKILL` 子进程后宿主存活，下一句自动重新拉起 |
| 切句判据 | 前端音量峰值 `SILENCE_PEAK=0.012` | **Silero VAD**（`silero_vad.onnx`，子进程内流式判句） | 句内换气不再被误切成碎片；不可用时自动回退峰值判据 |
| 平台 | 无检查，猜不到路径才报错 | 白名单 `darwin-arm64/darwin-x64/linux-arm64/linux-x64/win32-x64` | 不在名单早失败，报 `Local speech is unavailable for <id>`（与官方一致） |
| 整理 | 20s 超时才回退，且订阅漏了 `global` 收不到路由 | `{global:true, prepend:true}` 订阅 + 超时 + 并发竞速 | 首 token 250–730ms，整句 0.4–1.1s |
| 思考档位 | 未传 `reasoningEffort`，适配器默认 high | 显式 `off`（先查路由能力再降级） | 首字 2.0–2.4s → **214–604ms** |
| ASR 线程 | 2 | **4** | 14s 语音 514ms → **331ms**，30s 1262 → 850ms |
| 总链路 | 3.2s+，且经常不整理 | 热态 **0.62–1.08s**（中位 890ms），冷态 ~1.7s | 真宿主实测 8 次 |

## 安装

1. 本目录作为插件源：`package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`。
2. 在 DSH 的 Plugins 里添加本目录，或在 profile 的 `dsh.profile.bundles` 加入 `dsh-voice-llm`。
3. 模型文件默认在 `<DSH_HOME>/speech-models/sensevoice/`（`model.int8.onnx` + `tokens.txt` + **`silero_vad.onnx`，0.6.0 起必需**）。
   点面板上的 **下载模型** 让插件自己下（并发探测 huggingface.co / hf-mirror.com），或手工 `curl -L -O`。
   缺了会回退 HTTP 9881（但 9881 自 2026-12-07 起默认不在线，需手动 `asr_ctl.py start`）。

**改完插件必须重启 DSH**：插件装在 `<profile>/node_modules/` 下，被 dsh-hmr 的 `Config.ignored`（默认含 `**/node_modules`）排除，改文件不会触发重载。

## 配置（`cordis.patch.yml`）

| 字段 | 默认 | 说明 |
|---|---|---|
| `hotkey` | `Control` | 按住说话热键。修饰键（Control/Alt/Shift/Meta）随时可用；字母键在输入框里打字时让位。按住热键期间再敲别的键判为组合键，本次不录 |
| `vadSilenceMs` | `700` | 听写断句阈值：停顿超过它就上屏一句（200–5000） |
| `vadSegmentMinMs` | `320` | 听写防碎片：一段语音至少这么长（毫秒）才值得切出去上屏（100–5000） |
| `messageAutoSendMs` | `4000` | 语音消息可撤销窗口，到点自动 `submit()`；`0` = 不自动发送（上限 20000） |
| `asrMode` | `sensevoice` | `sensevoice` = 子进程内 sherpa 推理；`http` = 走 `asrUrl` |
| `asrModelDir` | 空 = `<DSH_HOME>/speech-models/sensevoice` | SenseVoice 模型目录 |
| `asrSherpaDir` | 空 = 自动探测 | `sherpa-onnx-node` 包目录。探测 `process.resourcesPath` 与 `dirname(process.execPath)/resources` 下的 `app/dsh`、`app.asar.unpacked/dsh`、`app.asar/dsh` 三条 |
| `asrNumThreads` | `4` | onnxruntime CPU 线程。实测 2→4 近线性提速（14s 语音 514→331ms），6/8 无增益 |
| `asrLoadTimeoutMs` | `30000` | 子进程冷加载上限（模型 239MB，实测 ~0.9s 含页缓存） |
| `asrUrl` | `http://127.0.0.1:9881/asr` | HTTP 回退接口，POST `{audio_b64, language}` |
| `asrTimeoutMs` | `30000` | HTTP 超时 |
| `asrHttpFallback` | `true` | 本地推理失败时自动回退 HTTP（日志记 `asr-local-fail`） |
| `polish` | `true` | 关掉则直接返回 ASR 原文 |
| `polishEffort` | `off` | 整理思考档。`off` = 关思考（首字 214–604ms）；`auto` = 不传，用适配器默认（deepseek 是 high，首字 2.0–2.4s）。插件会先查该路由支持哪些档，遇到不支持 off 的（workbuddy 只有 low/high/max）自动降级到 low |
| `polishTimeoutMs` | `1200` | 一次调用路径（Remote/桌宠）的整理超时；超时静默回退原文。**别调到 20000**，那是"感觉卡死"的来源 |
| `stage2TimeoutMs` | `4000` | 两段式话筒第二段（整理）的超时；此时原文已上屏，多等几秒无感 |
| `routeCooldownMs` | `120000` | 失败/超时的路由冷却多久不再重试 |
| `hedge` | `true` | 跟随路由与快通路不同时**并发竞速**，先出结果者胜，其余 abort |
| `fastProvider` | `deepseek-official` | 快通路（不思考的直连通道） |
| `fastModel` | `deepseek-chat` | **保持 deepseek-chat**。换成 `deepseek-flash` 会带 thinking：首 token 2124ms、high 档 3208ms 且可能空输出 |
| `llmProvider` / `llmModel` | 空 | `llm-fixed` 用；也作为 `llm-follow` 没有历史路由时的兜底 |
| `llmSystem` | 内置整理提示词 | 4 条：补标点纠同音字、保留 GPT/API/DSH 等专有名词、删语气词、只输出正文。置空可跳过整理 |
| `maxOutputChars` | `2000` | 整理结果上限，超了回退原文 |
| `log` | `true` | 写 `<DSH_HOME>/logs/voice-llm.log`（512KB 轮转） |

### 设置页（`export const Config`）

插件根导出 `Config`：一个零依赖的手写 schema，同时满足两条宿主消费链：

- **cordis 校验**：`runtime.Config['~standard'].validate(config)` —— 必须有 `'~standard'` 属性，同步返回 `{value}` 或 `{issues}`。
- **dsh-settings 生成表单**：`'toJSON' in Config` 只是"认不认"的门槛，拿到手之后它把 `Config` 当**完整 schemastery node** 用——`volatileForm()` 第一行就是 `schema.meta.volatile`，还会读 `schema.type` / `schema.dict`。所以 `Config` 必须同时具备 **`type` + `meta` + `dict` + `toJSON()`** 四个成员（`toSchemaNode()` 负责包出来）。**只给 `toJSON` 会让 `settings.describe()` 抛 `TypeError: Cannot read properties of undefined (reading 'volatile')`，进而 `desktop welcome: Web RPC failed`、主进程直接崩——0.5.0 就是这么炸的。**
- `toJSON()` 必须产出可喂给 schemastery 的 `{uid, refs}` 文档，且**每次返回全新深拷贝**：`plainSchema` 会 `new z(doc)` 后 walk 改 `meta`，复用同一份文档会被污染。

暴露 15 个字段到设置页：`hotkey` `vadSilenceMs` `vadSegmentMinMs` `messageAutoSendMs` `asrMode` `asrModelDir` `asrNumThreads` `polish` `polishEffort` `polishTimeoutMs` `stage2TimeoutMs` `fastProvider` `fastModel` `maxOutputChars` `log`，每个都带 `meta.volatile: true`。

三个已踩过的坑：
- **根 `meta.volatile` + 子字段 volatile 会被拒**：`ValidationError: $.hotkey volatile fields require a fixed object path without an enclosing volatile field`。所以根 meta 留空，逐字段标。
- **number 字段不 auto-coerce**：字符串 `'900'` 直接报 issue。手写别指望类型转换。
- **越界只夹紧不报错**：`validateAgainst` 遇到超范围数字返回 `min`/`max`，不 push issue —— 否则用户填个 9000 会让整个插件起不来。

## 两个 Provider

- `llm-follow` 大模型语音（跟随当前模型）：记忆最近一次真实 `llm/stream` 的 `{provider, model}`；没有历史时退到快通路。
- `llm-fixed` 大模型语音（固定模型）：只读配置；未配置时退到快通路，再无则回退 ASR 原文并 `console.warn` 一次。

## HTTP 接口

宿主侧在 `apply()` 里注册一个 `kind:'prefix'` 的 webServer 路由，前缀 `/dsh-voice-llm`。
**分流按 `String(req.url).split('?')[0]` 比路径**，不要拿 `req.url` 做精确相等（带 query 会漏到 404）。

| 端点 | 方法 | 入参 | 出参 |
|---|---|---|---|
| `/dsh-voice-llm/recognize` | POST | `{ audioBase64, language?, providerId? }` | `{ ok:true, text, audioSeconds, asrMs }` |
| `/dsh-voice-llm/polish` | POST | `{ text, providerId?, timeoutMs? }` | `{ ok:true, text, route, ms }` |
| `/dsh-voice-llm/config` | GET | — | `{ ok, hotkey, vadSilenceMs, vadSegmentMinMs, messageAutoSendMs, polish, polishEffort, stage2TimeoutMs, asrMode, modelReady, modelDir, modelFiles, vadReady }` |
| `/dsh-voice-llm/vad/begin` | POST | `{ silenceMs }` | `{ ok, id }`（`silenceMs >= 60000` → `{ ok, disabled:true }`） |
| `/dsh-voice-llm/vad/feed?id` | POST | 裸 little-endian Float32（16k 单声道） | `{ ok, speech, flush }` |
| `/dsh-voice-llm/vad/end?id` | POST | — | `{ ok }` |
| `/dsh-voice-llm/model` | GET | — | `{ ok, dir, ready, files:[{file, required, bytes, size, ok}] }` |
| `/dsh-voice-llm/model/download` | POST | `{ mirror? }` | NDJSON 流 |

失败一律 `{ ok:false, error }`，状态码 400（坏输入）/ 404（未知端点）/ 405（方法不对）/ 413（body > 8MB）/ 502（识别或整理失败）。
请求体上限 8MB（约 4 分钟 16k 单声道 WAV 的 base64），客户端硬上限录音 180s。


### 听写「点结束没反应」+ 杂音上屏（0.6.1 修的回归）

两条互相叠加的坑：

1. **busy 态没有「结束」入口。** 听写的 `onSegment` 一进来就把 `runtime.phase` 置 `busy`，要等 ASR + 润色跑完才回 `recording`；而「结束」按钮的渲染条件是 `phase === 'recording'`。于是**只要有一句正在识别，面板上就没有结束按钮**（只剩「取消」，点了会丢掉全部已录内容）。点波形按钮也没用 —— `startDictation()` 第一行是 `if (runtime.phase !== 'idle') return`，静默吞掉。
   0.6.1：结束按钮与波形按钮的守卫都放宽到 `recording || busy`，`stopDictation()` 加 `runtime.stopping` 标志 —— 录音立刻停，已排队的那句照常上屏，收尾状态不被排队任务的 finally 覆盖回 `recording`。
2. **杂音段被当一句话送 ASR。** 旧判据只看 `voicedMs >= segmentMinMs`，4 秒空调声里只要有 320ms 被判成语音就 flush，ASR 吐 1~3 个字垃圾（日志里 `audioSec=3.7~4.8 chars=1~3` 就是这个）。`take()` 的全静音过滤阈值只有 `0.004`，键盘声都能过。
   0.6.1：`vad-decide.mjs` 新增 `decideSegment()` 与 `DENSITY_MIN = 0.15`（语音占段总时长下限，4 秒里至少 0.6 秒真语音），返回 `hold|flush|discard`；`speech-server` 的 `/vad/feed` 累加 `session.totalMs` 并把 `discard` 一起返回，flush/discard 都清零累计；客户端拿到 `discard` 调 `drop()` 清空缓冲区，`stop()` 手动收尾时也走 `density() < DENSITY_MIN` 闸。

### 客户端两段式上屏（0.5.2 修的回归）

`recognizeAndInsert()` 的入参是**两种类型混着传**的：

- 听写切段（`onSegment`）给的是 16k `Float32Array` 采样；
- 按住说话收尾 / 听写收尾 / 语音消息给的是 `Recorder.stop()` **已经 `encodeWave` 过的 WAV 字节**（`Uint8Array`）。

0.5.0 抽这个函数时无条件 `encodeWave(samples)`，于是 WAV 字节被当成浮点采样**再编码一次**：44 字节 RIFF 头连同 PCM 数据全部落在 `[-1,1]` 之外，被 `Math.max(-1, Math.min(1, …))` 压成满幅削波方波，时长翻倍。ASR 收到的是纯噪声，只吐一两个字。

症状很有欺骗性：服务端日志一切正常（`stage1` 有 `asrMs`、有 `chars`，`stage2` 也跑完了），因为**上屏是成功的** —— `/polish` 只在 `insertRaw` 成功后才发。上屏链路没问题，坏的是送进 ASR 的音频。

守卫就一行：

```js
const wav = input instanceof Uint8Array ? input : encodeWave(input)
```

**凡是把"采样"和"已编码字节"混着传给同一个函数的，抽函数时都要先定死类型契约** —— 0.4.0 的 `finish` 直接 `audioBase64(wav)`，从来没有"采样还是字节"的歧义，是 0.5.0 把它引进去的。

### 模型下载流

`content-type: application/x-ndjson`，每行一个 JSON 事件：

```
{"type":"start","dir":"…","files":[…]}
{"type":"progress","file":"model.int8.onnx","received":1048576,"total":239233841}
{"type":"file-done","file":"model.int8.onnx"}
{"type":"file-done","file":"silero_vad.onnx"}
{"type":"done","dir":"…","status":{…}}                    // 之后 localAsr.reset() + start() 预热
{"type":"error","error":"…"}
```

先写 `<file>.part`，字节数对上了才 `renameSync`，断线不会留下半个 `model.int8.onnx`。
**三个文件缺一不可**（0.6.0 起 `silero_vad.onnx` 也是必需项：判句靠它），任何一个下载失败都会 emit `error` 并中断。

## 日志格式

一次调用路径每行一条：

```
provider=llm-follow engine=sensevoice audioSec=4.336 asrMs=224 asrChars=22 plan=deepseek-official/deepseek-chat effort=off winner=deepseek-official/deepseek-chat polishMs=574 outChars=22 totalMs=798
```

两段式拆成两行：

```
stage1 engine=sensevoice audioSec=4.336 asrMs=1137 chars=22
stage2 plan=deepseek-official/deepseek-chat effort=off budget=4000 winner=deepseek-official/deepseek-chat inChars=22 outChars=24 polishMs=712
```

异常行：`asr-fail` / `asr-local-fail` / `asr-preload-fail` / `polish-fail-all` / `polish-fail` / `empty` / `http-fail`。

## 客户端（`client.js`）

单文件 CJS bundle，由宿主 `window.__ModuleLoader__.load({ id:'dsh-voice-llm', factory(require){…} })` 载入
（`package.json` 的 `dsh.client` = `{ platform:'web', immediately:true, inject:['@deepseek-ai/dsh-client-ui-conversation'] }`）。

- **两个插槽**：`conversation.input.right`（话筒，order 40）与 `conversation.input.activity`（听写/语音消息/下载面板）。
  activity 非空时宿主把 `conversation.input.right` 整组 `hidden`（`InputBar.tsx:537`），所以录音态必须靠 activity 槽展开。
- 录音：`getUserMedia` → `AudioContext` → `createScriptProcessor(1024,1,1)` → 16k 线性重采样 → 44 字节 RIFF PCM16。
  **切句判据走 Silero VAD**（0.6.0）：`Recorder` 把 16k 采样攒够 `VAD_FEED_MIN_SAMPLES=1600`（约 100ms）就 POST `/vad/feed`，服务端回 `{ speech, flush, discard }`，`flush=true` 才切段，`discard=true` 直接清空缓冲区（0.6.1）。
  `vadReady=false`（模型没装 / 平台不在白名单 / 宿主不支持）时**自动退回 `SILENCE_PEAK=0.012` 音量阈值**，一句都不会丢，但会 `flash` 一条「噪声判断不可用，已退回音量判句（杂音可能上屏）」提示（0.6.1）；
  Silero 迟迟不判 flush 时还有看门狗（静音超过 `silenceMs * 3 + 1500ms`）按峰值兜一刀，绝不让听写卡成"永远不出字"。
  `VadLink` 用 `this.queue` 串行化请求 —— 并发 POST 会让服务端会话计时错乱。PTT 传 `silenceMs=1e9` 不建会话、不分段。
- 插入：`inputActions.captureInsertion()` 拿 span → `insertText(raw, span)` → 整理回来复核 `liveDraft().slice(from, from+raw.length) === raw` → 重新取 `captureInsertion().draftRev` → `insertText(next, {start, end, draftRev})`。
  插入成功后自己预测新 draft 写进 `draftRef`，因为 React 尚未重渲染时读到的是旧草稿，第二段会白白放弃。
- 语音消息：`actions.submit()` 发送，倒计时期间 `setDraft`/`submit` 由界面接管；撤销只停倒计时，不删已插入文本。
- 键盘：监听装在 `apply(ctx)` 里（不依赖插槽挂载），捕获期 keydown；按住热键 `HOLD_ARM_MS=200` 后才开麦，给组合键留暴露窗口。

## 回滚

删掉 profile 的 bundle 行，或把 `asrMode` 改回 `http` 只回退 ASR 引擎。详见 `../docs/部署与回滚.md`。