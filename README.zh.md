# dsh-voice-llm

**给 DeepSeek Harness 的语音输入：独立子进程 SenseVoice 识别 → 大模型整理 → 文字落进输入框草稿。**

说一句话，约 380ms 原文先上屏；再过一秒左右，整理好的句子（补标点、去口癖、纠同音错字）原地替换掉它。
**原文永远先落地**，不用对着空输入框等。

```
说话 → 松手
   ├─ POST /dsh-voice-llm/recognize   (~380ms)  → 原文插进草稿
   └─ POST /dsh-voice-llm/polish      (≤4s)     → span-CAS 原地替换成整理版
```

第二段回来之前你要是动过草稿，替换会按 draft 版本号自动放弃，**你打的字一个都不会被覆盖**。

---

## 三种说话方式

| 方式 | 怎么用 | 行为 |
|---|---|---|
| **按住说话** | 按住话筒按钮，或按住键盘 `Control` | 按住期间录音，松手上屏；按住时把鼠标拖走（或按 `Esc`）丢弃本次 |
| **听写** | 点一下面板上的波形按钮 | 一直听着，每次停顿超过 `vadSilenceMs` 就把这句上屏；再点一下（或点「结束」）结束，识别中也能停 |
| **语音消息** | 按住波形按钮 | 录到你停顿，然后进入 `messageAutoSendMs` 倒计时，倒计时结束自动发送。点「撤销」取消，点「发送」立刻发 |

`Esc` 随时取消正在进行的一切。组合键不会误触发：按住热键期间再敲别的键（`Ctrl+C` 之类）会被判成组合键，本次不录音。

## 为什么要另做一个

官方话筒是**一次性插入**：等识别和整理都跑完，才把字插进去一次——实测输入框空等 1.0~1.5s。
其中整理占 60~79%（识别中位 383ms、整理中位 1067ms）。本插件把这个顺序倒过来：先上原文，整理回来再原地替换。

| 环节 | 官方 / 常见方案 | 本插件 | 实测 |
|---|---|---|---|
| 识别引擎 | faster-whisper small，CPU int8，走 HTTP | **SenseVoice int8**，sherpa-onnx，独立子进程 + loopback HTTP | 1300–1550ms → **热态 150–240ms**（冷启 876–1150ms） |
| 识别隔离 | worker 线程：原生段错误会把整个 DSH 主进程带走 | `node:child_process` 子进程 + 64 位 hex bearer token，崩了只丢这一句 | 手动 `SIGKILL` 子进程后宿主存活，下一句自动重新拉起 |
| 听写断句 | 前端音量峰值 `SILENCE_PEAK=0.012` | **Silero VAD**（`silero_vad.onnx`，子进程内流式判句）+ 语音占比下限 `DENSITY_MIN=0.15`（0.6.1） | 句内换气不再被误切成碎片；空调/风扇声这类杂音段直接丢弃不送识别；VAD 不可用时回退峰值判据并弹提示 |
| 平台检查 | 没有，猜不到路径才报错 | 白名单 `darwin-arm64/darwin-x64/linux-arm64/linux-x64/win32-x64` | 不在名单早失败，报 `Local speech is unavailable for <id>`（与官方一致） |
| 整理思考档 | 不传 `reasoningEffort`，适配器默认 `high` | 显式 `off`，先查路由能力再降级 | 首字 2.0–2.4s → **214–604ms** |
| 识别线程 | 2 | **4** | 14s 语音 514 → **331ms**；30s 1262 → 850ms |
| 端到端 | 3.2s+，且经常跳过整理 | 热态 **622–1077ms**（8 次，中位 890ms） | 真宿主、真模型 |

线程扫描（14s 中文语音，3 次取最小）：1 线 970ms / 2 线 514ms / **4 线 331ms** / 6 线 335ms —— 4 已是拐点。

## 前置条件

- **DeepSeek Harness 桌面端 ≥ 0.2.2-rc.5**。本 bundle 复用宿主的
  `@deepseek-ai/dsh-experimental-speech-to-text`、`@deepseek-ai/dsh-experimental-api-speech-to-text`
  与宿主自带的 `sherpa-onnx-node`，**不需要**你自己 pnpm 装这些。
- **SenseVoice 模型文件**（约 229 MiB，不随包发布）。点面板上的 **下载模型**，插件会把
  `model.int8.onnx`、`tokens.txt`、`silero_vad.onnx` 下到 `<DSH_HOME>/speech-models/sensevoice`，
  并先并发探测 `huggingface.co` 与 `hf-mirror.com`，用先回话的那个。手工下载：

  ```bash
  mkdir -p ~/.dsh/speech-models/sensevoice
  cd ~/.dsh/speech-models/sensevoice
  curl -L -O https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/model.int8.onnx
  curl -L -O https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/tokens.txt
  curl -L -O https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/silero_vad.onnx
  ```

  目录里**三个文件都必须有** —— 0.6.0 起 `silero_vad.onnx` 也是必需项，因为听写断句改走 Silero VAD。
  放别处就把 `asrModelDir` 指过去。`DSH_HOME` 可覆盖 `~/.dsh`。
- DSH 里有一条可用的大模型路由。没有也能用，只是出原文不整理。
- **平台**只支持 `darwin-arm64` / `darwin-x64` / `linux-arm64` / `linux-x64` / `win32-x64` 五种组合
  （与宿主自带语音插件同一份名单，也就是 sherpa-onnx 有预编译包的组合）。不在名单里会早失败并报
  `Local speech is unavailable for <平台>-<架构>`，不会拖到运行时炸「找不到原生模块」。识别跑 CPU，不需要显卡。

## 安装

四选一：

0. **插件市场（最省事）** —— Plugins → Experimental plugins → 打开 *Custom plugin indexes* →
   Discover → Index sources 加 `https://raw.githubusercontent.com/wuhu-iphn/dsh-voice-llm/main/dsh-market-index.json`
   → 在列表里装「语音输入（SenseVoice + 大模型整理）」。
1. **Tarball** —— 从 [Releases](https://github.com/wuhu-iphn/dsh-voice-llm/releases) 下 `dsh-voice-llm-0.6.2.tgz`，
   用 Plugins → Add plugin 装。
2. **Git** —— `dsh plugin --profile <profile> add git+https://github.com/wuhu-iphn/dsh-voice-llm.git`
   （不锁版本；市场索引会锁到具体 commit）。
3. **本地 bundle 列表** —— 在 `<profile>/package.json` 的 `dsh.profile.bundles` 里加 `"dsh-voice-llm"`。

然后重启 DSH。输入框右侧出现话筒（`conversation.input.right`）；听写 / 语音消息面板挂在
`conversation.input.activity`，只在真的有动作时才展开。

**本 bundle 会停用官方话筒**（`@deepseek-ai/dsh-experimental-client-ui-voice-input`），否则两者抢同一个位置。
想换回官方话筒：取消 `cordis.patch.yml` 里那条 insert 的注释，并删掉 `package.json` 的 `dsh.client` 字段。

## 设置页

插件根导出 `Config` schema，所以 **设置 → 插件 → 插件设置 → dsh-voice-llm** 会有一个自动生成的表单，
可改 15 项：热键、断句阈值、最短成段长度、撤销窗口、润色开关与思考档、模型目录、线程数、快通路、日志。
标为 *volatile* 的字段就是宿主允许运行时修改的那批，其余留在 `cordis.patch.yml` 里。

## 配置

全部在 `cordis.patch.yml` 的 `voice-llm` 条目下。

| 字段 | 默认 | 说明 |
|---|---|---|
| `hotkey` | `Control` | 按住说话的热键 |
| `vadSilenceMs` | `700` | 听写断句阈值，停顿超过它就上屏一句 |
| `vadSegmentMinMs` | `320` | 听写防碎片：一段语音至少这么长（毫秒）才值得切出去上屏 |
| `messageAutoSendMs` | `4000` | 语音消息可撤销窗口；`0` = 不自动发送 |
| `asrMode` | `sensevoice` | `sensevoice` = 子进程内 sherpa；`http` = 只用 `asrUrl` |
| `asrModelDir` | 空 = `<DSH_HOME>/speech-models/sensevoice` | SenseVoice 目录 |
| `asrSherpaDir` | 空 = 自动探测 | `sherpa-onnx-node` 包目录；按 `process.resourcesPath` 与宿主可执行文件目录探测，装在非常规位置时手填 |
| `asrNumThreads` | `4` | onnxruntime CPU 线程 |
| `asrLoadTimeoutMs` | `30000` | 子进程冷加载上限 |
| `asrHttpFallback` | `true` | 本地推理失败时回退 `asrUrl` |
| `asrUrl` | `http://127.0.0.1:9881/asr` | POST `{audio_b64, language}` |
| `polish` | `true` | 关掉则直接返回识别原文 |
| `polishEffort` | `off` | 整理的思考档。`off` = 不思考（快）；`auto` = 交给适配器（DeepSeek 默认 `high`，首字慢 5–10 倍）。插件先查能力，不支持 `off` 就降级到 `low` |
| `polishTimeoutMs` | `1200` | 一次调用路径（Remote / 桌宠）的预算，超时回退原文 |
| `stage2TimeoutMs` | `4000` | 两段式话筒第二段的预算；原文已上屏，等得起 |
| `routeCooldownMs` | `120000` | 失败路由冷却时长 |
| `hedge` | `true` | 「当前模型」与快通路并发竞速，先出合格结果者胜 |
| `fastProvider` / `fastModel` | `deepseek-official` / `deepseek-chat` | 快通路。保持 `deepseek-chat`：`deepseek-flash` 会思考，首字 2.1–7.4s |
| `llmProvider` / `llmModel` | 空 | 只有 `llm-fixed` 用 |
| `maxOutputChars` | `2000` | 返回文本硬上限 |
| `log` | `true` | 每段一行日志，落在 `<DSH_HOME>/logs/voice-llm.log` |

### 两个 SpeechProvider

`SpeechInput` 只有 `{ audio, language }`，拿不到会话上下文，所以注册两个 provider 让用户在语音设置里选：

| Provider | 用哪个模型 |
|---|---|
| `llm-follow`（默认） | 本宿主**最近一次真实 LLM 请求**的 `{provider, model}`，靠 `ctx.on('llm/stream', fn, { global: true, prepend: true })` 记录；没有则退快通路 |
| `llm-fixed` | 配置里的 `llmProvider` / `llmModel`；没有则退快通路，再没有就只出原文 |

`{ global: true, prepend: true }` 是必须的——不带就收不到别处发起的请求，`lastRoute` 永远是 `null`，整理会静默失效。

## HTTP 路由

界面走插件自己的几条路由：

| 路由 | Body | 返回 |
|---|---|---|
| `POST /dsh-voice-llm/recognize` | `{ audioBase64 }`（16kHz 单声道 PCM16 WAV） | `{ text, audioSeconds, asrMs }` —— 只识别，约 380ms |
| `POST /dsh-voice-llm/polish` | `{ text, providerId?, timeoutMs? }` | `{ ok, text, route, ms }` —— 只整理 |
| `GET /dsh-voice-llm/config` | — | `{ hotkey, vadSilenceMs, vadSegmentMinMs, messageAutoSendMs, polish, asrMode, modelReady, modelDir, modelFiles, vadReady }` |
| `POST /dsh-voice-llm/vad/begin` | `{ silenceMs }` | `{ ok, id }`；`silenceMs >= 60000`（按住说话）返回 `{ ok, disabled:true }` |
| `POST /dsh-voice-llm/vad/feed?id` | 裸 little-endian Float32（16k 单声道） | `{ ok, speech, flush }` —— `flush` 为真才切段上屏 |
| `POST /dsh-voice-llm/vad/end?id` | — | `{ ok }` |
| `GET /dsh-voice-llm/model` | — | `{ dir, ready, files:[{file, required, bytes, size, ok}] }` |
| `POST /dsh-voice-llm/model/download` | `{ mirror? }` | NDJSON 流：`start` / `progress` / `file-done` / `warn` / `done` / `error` |

运行中的宿主上可直接冒烟：

```bash
curl -s -X POST http://127.0.0.1:<port>/dsh-voice-llm/polish \
  -H 'content-type: application/json' \
  -d '{"text":"测试一下润色"}'
# {"ok":true,"text":"测试一下润色。","route":"deepseek-official/deepseek-chat","ms":1613}
```

## 失败时怎么表现

- 识别整条链挂了 → 路由抛错（HTTP 502），界面提示失败，草稿不动。
- 整理失败 / 超时 / 输出不可信 → **保留识别原文**，绝不给空结果，也不编造文本。
- 识别返回空串 → `{ text: "" }`（宿主约定：没识别到人声）。
- 第二段替换被拒（你改过草稿、切了会话、命令 chip 重写了草稿）→ 原文原样留着。
- 下载中断 → 先写 `.part`，校验字节数后 rename；断线不会留下半个 `model.int8.onnx`。

## 排错

| 现象 | 原因 | 处理 |
|---|---|---|
| `找不到 sherpa-onnx-node（可用 asrSherpaDir 指定）` | 宿主安装路径没被识别 | 把 `asrSherpaDir` 指到 `<安装目录>/resources/app/dsh/node_modules/sherpa-onnx-node` |
| `SenseVoice 模型缺失: <dir>` | 模型文件没下 | 点「下载模型」，或手工把三个文件下到该目录 |
| `Local speech is unavailable for <id>` | 平台不在白名单 | 换到五种受支持组合之一；sherpa-onnx 在别的组合上没有预编译原生包 |
| 识别子进程崩过（日志里 `asr-fail`） | 原生扩展段错误 | 不用管：只丢那一句话，下一句自动重新拉起子进程 |
| 点话筒没反应也不报错 | 官方话筒还开着，两者抢位 | 确认 `ui-voice-input` 那条 insert 仍是注释状态 |
| 热键没反应 | 焦点在输入框里，而热键不是修饰键（比如 `F9`） | 修饰键（`Control`/`Alt`）随时可用；字母键在打字时让位 |
| 从来不整理 | `lastRoute` 为 null，订阅丢了 `{global:true, prepend:true}` | 保留该选项；或改用 `llm-fixed` |
| 第一句慢（约 1s），之后很快 | 模型冷加载 | 正常，子进程在插件启动时就预热 |
| 日志里 `UNSUPPORTED_REASONING_EFFORT` | 该路由没有 `off` 档（只有 low/high/max） | 自动降级到 `low`，无需处理 |

## 边界

- 按住说话与听写只往草稿里插字；只有语音消息会发送，而且要等完撤销窗口。
- 一次一句；sherpa 的 recognizer 非线程安全，任务串行排队。
- 听写是一条长 `getUserMedia` 流，采样攒够约 100ms 就喂给子进程里的 Silero VAD，由它判「这段是不是人声 / 该不该切」，
  句内没有流式中间结果。VAD 不可用时退回前端音量峰值判据（并弹提示）；VAD 迟迟不判时还有看门狗按峰值兜一刀，不会卡成「永远不出字」。
  0.6.1：子进程同时统计「本段总时长」与「其中语音时长」，占比低于 `DENSITY_MIN=0.15` 的段直接 `discard`（不送 ASR）；
  手动点「结束」收尾时客户端也走同一道密度闸，录音里只有风扇声不会再整段送识别。
- provider 的 `location` 报 `cloud`（宿主只接受 `host-local` / `cloud`），因为音频可能送到云端大模型整理；识别本身在本机。
- SenseVoice 模型约 229 MiB，有意不打包。

## 目录

```
.
├─ package.json          dsh.bundle.patch + dsh.client
├─ cordis.patch.yml      insert：speech-to-text / api-speech-to-text / voice-llm
├─ client.js             话筒（conversation.input.right）+ 语音条（conversation.input.activity）
└─ dsh/
   ├─ index.js           宿主侧插件，零 npm 依赖（sherpa 走 createRequire）；导出 Config
   ├─ asr-process.mjs    拉起/回收语音子进程，崩了自动重启
   ├─ asr-child.mjs      子进程入口：加载 SenseVoice + Silero VAD，起 loopback HTTP
   ├─ speech-server.mjs  子进程里的 loopback HTTP 服务（bearer token、/transcribe、/vad/*）
   ├─ vad-decide.mjs     纯函数切句判定（hold/flush/discard）+ VAD 参数夹紧
   ├─ platform.mjs       平台白名单
   └─ README.md          逐项配置与日志格式
```

## 更新记录

- **0.6.2**：修复大模型偶尔把「请提供需要校对的那段语音转写内容。」这类索要输入的元话语当作润色结果上屏的问题。8 字以内的短句不再调用润色，原文直接上屏；其余情况遇到元话语自动丢弃该次润色结果、保留原文。

## 许可

MIT。