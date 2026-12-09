# dsh-voice-llm

**Voice typing for DeepSeek Harness: in-process SenseVoice ASR → LLM cleanup → text lands in the composer.**

Speak, release, and the raw transcript is in the composer in about 380 ms; a second later the polished
sentence (punctuation, disfluencies removed, homophones fixed) replaces it in place. The raw text is
always on screen before cleanup starts, so you never stare at an empty composer.

```
speak → release
   ├─ POST /dsh-voice-llm/recognize   (~380 ms)  → raw text inserted into the draft
   └─ POST /dsh-voice-llm/polish      (≤4 s)     → span-CAS replace with the cleaned sentence
```

If you edit the draft while the second stage is in flight, the replace is dropped (draft revision check)
and your text stays exactly as you typed it.

---

## Three ways to speak

| Mode | How | Behaviour |
|---|---|---|
| **Hold to talk** | press and hold the mic button, or hold `Control` | records while held, inserts on release. Drag the pointer away (or press `Esc`) to throw it away |
| **Dictation** | click the waveform button in the bar | keeps listening; every pause longer than `vadSilenceMs` flushes that sentence to the composer. Click again (or press 「结束」) to stop — stopping also works while a sentence is still being recognized |
| **Voice message** | press and hold the waveform button | records until you pause; the draft then sends itself after the `messageAutoSendMs` undo window. 撤销 cancels the send, 发送 sends immediately |

`Esc` cancels anything in flight. Composite shortcuts never trigger recording: pressing any other key
while the hotkey is held (e.g. `Ctrl+C`) marks it as a combo and drops the take.

## Why another voice plugin

The stock voice input inserts text **once**, after ASR *and* cleanup both finish — measured 1.0–1.5 s of a
completely empty composer. Cleanup is 60–79 % of that wait (ASR median 383 ms, cleanup median 1067 ms), so
this plugin inverts the order: raw text first, cleanup as an in-place replacement.

| Stage | Stock / typical setup | Here | Measured |
|---|---|---|---|
| ASR engine | faster-whisper small, CPU int8, over HTTP | **SenseVoice int8**, sherpa-onnx, worker thread in-process | 1300–1550 ms → **150–240 ms warm** (876–1150 ms cold) |
| Cleanup effort | `reasoningEffort` not passed → adapter default `high` | explicit `off`, with capability probe + fallback | first token 2.0–2.4 s → **214–604 ms** |
| ASR threads | 2 | **4** | 14 s clip: 514 → **331 ms**; 30 s: 1262 → 850 ms |
| End to end | 3.2 s+, cleanup often skipped | **622–1077 ms** warm (median 890 ms), 8 runs | real host, real model |

Thread scan (min of 3, 14 s Chinese clip): 1 thread 970 ms / 2 threads 514 ms / **4 threads 331 ms** /
6 threads 335 ms — 4 is the knee.

## Requirements

- **DeepSeek Harness desktop ≥ 0.2.2-rc.5.** The bundle reuses the host's own
  `@deepseek-ai/dsh-experimental-speech-to-text` and `@deepseek-ai/dsh-experimental-api-speech-to-text`
  packages and the host's bundled `sherpa-onnx-node`; you do **not** `pnpm add` those yourself.
- **SenseVoice model files** (~229 MiB, not shipped in the package). Click **下载模型** in the voice bar
  and the plugin downloads `model.int8.onnx`, `tokens.txt` and `silero_vad.onnx` into
  `<DSH_HOME>/speech-models/sensevoice`, probing `huggingface.co` and `hf-mirror.com` and using
  whichever answers first. By hand:

  ```bash
  mkdir -p ~/.dsh/speech-models/sensevoice
  cd ~/.dsh/speech-models/sensevoice
  curl -L -O https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/model.int8.onnx
  curl -L -O https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/tokens.txt
  curl -L -O https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/silero_vad.onnx
  ```

  The directory must contain **all three** files — as of 0.6.0 `silero_vad.onnx` is required too, because
  dictation segmentation now runs Silero VAD. Any SenseVoice int8 export works; point `asrModelDir` at it
  if you keep it elsewhere. `DSH_HOME` overrides `~/.dsh`.
- A working LLM route in DSH for the cleanup stage. Without one the plugin still returns raw ASR text.
- **Platform:** one of `darwin-arm64`, `darwin-x64`, `linux-arm64`, `linux-x64`, `win32-x64` — the same
  list the host's own speech plugin accepts (those are the combos sherpa-onnx ships prebuilt binaries for).
  Anything else fails early with `Local speech is unavailable for <platform>-<arch>` instead of dying later
  on a missing native module. ASR runs on CPU, no GPU needed.

## Install

Pick one:

0. **Plugin market (easiest)** — Plugins → Experimental plugins → enable *Custom plugin indexes* →
   Discover → Index sources → add `https://raw.githubusercontent.com/wuhu-iphn/dsh-voice-llm/main/dsh-market-index.json`
   → install **Voice typing (SenseVoice + LLM cleanup)** from the list.
1. **Tarball** — download `dsh-voice-llm-0.6.2.tgz` from [Releases](https://github.com/wuhu-iphn/dsh-voice-llm/releases)
   and install it via Plugins → Add plugin.
2. **Git** — `dsh plugin --profile <profile> add git+https://github.com/wuhu-iphn/dsh-voice-llm.git`
   (pins nothing; the market index pins a commit).
3. **Local bundle list** — add `"dsh-voice-llm"` to `dsh.profile.bundles` in `<profile>/package.json`.

Restart DSH afterwards. A mic button appears at the right edge of the composer
(`conversation.input.right`); the dictation / voice-message bar mounts in `conversation.input.activity`
and only expands while something is actually happening.

**This bundle disables the stock mic UI** (`@deepseek-ai/dsh-experimental-client-ui-voice-input`), because
the two would both claim the same slot. To go back to the stock button, uncomment that entry in
`cordis.patch.yml` and remove the `dsh.client` field from `package.json`.

## Settings page

The plugin exports a `Config` schema, so **Settings → Plugins → Plugin settings → dsh-voice-llm** shows a
generated form with 15 adjustable fields (hotkey, silence threshold, minimum segment length, undo window,
polish toggle, effort, model directory, thread count, fast route, log). Fields marked *volatile* are the ones the host lets you
edit at runtime; the rest stay in `cordis.patch.yml`.

## Configuration

Everything lives under the `voice-llm` plugin entry in `cordis.patch.yml`.

| Key | Default | Meaning |
|---|---|---|
| `hotkey` | `Control` | key to hold for hold-to-talk |
| `vadSilenceMs` | `700` | dictation silence threshold; a longer pause flushes the sentence |
| `messageAutoSendMs` | `4000` | voice-message undo window; `0` never auto-sends |
| `asrMode` | `sensevoice` | `sensevoice` = in-process sherpa; `http` = only use `asrUrl` |
| `asrModelDir` | empty = `<DSH_HOME>/speech-models/sensevoice` | SenseVoice directory |
| `asrSherpaDir` | empty = auto-detect | `sherpa-onnx-node` package dir; probed from `process.resourcesPath` and the host executable dir. Set it if your install is unusual |
| `asrNumThreads` | `4` | onnxruntime CPU threads |
| `asrLoadTimeoutMs` | `30000` | worker cold-load limit |
| `asrHttpFallback` | `true` | fall back to `asrUrl` when local inference fails |
| `asrUrl` | `http://127.0.0.1:9881/asr` | POST `{audio_b64, language}` |
| `polish` | `true` | `false` returns raw ASR text |
| `polishEffort` | `off` | reasoning effort for cleanup. `off` = no thinking (fast); `auto` = leave to the adapter (DeepSeek defaults to `high`, 5–10× slower first token). Capability is probed first and degrades to `low` when `off` is unsupported |
| `polishTimeoutMs` | `1200` | budget for the one-shot path (Remote / companion apps). On timeout the raw text is returned |
| `stage2TimeoutMs` | `4000` | budget for the second stage of the two-stage mic; raw text is already on screen, so waiting is cheap |
| `routeCooldownMs` | `120000` | a failing route is skipped for this long |
| `hedge` | `true` | race "current model" against the fast route, first good answer wins |
| `fastProvider` / `fastModel` | `deepseek-official` / `deepseek-chat` | the fast route. Keep `deepseek-chat`: `deepseek-flash` thinks, first token 2.1–7.4 s |
| `llmProvider` / `llmModel` | empty | used by the `llm-fixed` provider only |
| `maxOutputChars` | `2000` | hard cap on returned text |
| `log` | `true` | one line per stage in `<DSH_HOME>/logs/voice-llm.log` |

### Two speech providers

`SpeechInput` carries only `{ audio, language }` — no session context — so the plugin registers two
providers and lets you choose in the voice settings:

| Provider | Model used |
|---|---|
| `llm-follow` (default) | the `{provider, model}` of the **last real LLM request** in this host, captured with `ctx.on('llm/stream', fn, { global: true, prepend: true })`; falls back to the fast route |
| `llm-fixed` | `llmProvider` / `llmModel` from config; falls back to the fast route, then to raw text |

`{ global: true, prepend: true }` is mandatory — without it the subscription never sees requests started
elsewhere and `lastRoute` stays `null`, silently disabling cleanup.

## HTTP routes

The UI talks to the host over the plugin's own routes:

| Route | Body | Returns |
|---|---|---|
| `POST /dsh-voice-llm/recognize` | `{ audioBase64 }` (16 kHz mono PCM16 WAV) | `{ text, audioSeconds, asrMs }` — ASR only, ~380 ms |
| `POST /dsh-voice-llm/polish` | `{ text, providerId?, timeoutMs? }` | `{ ok, text, route, ms }` — cleanup only |
| `GET /dsh-voice-llm/config` | — | `{ hotkey, vadSilenceMs, messageAutoSendMs, polish, asrMode, modelReady, modelDir, modelFiles }` |
| `GET /dsh-voice-llm/model` | — | `{ dir, ready, files:[{file, required, bytes, size, ok}] }` |
| `POST /dsh-voice-llm/model/download` | `{ mirror? }` | NDJSON stream: `start` / `progress` / `file-done` / `warn` / `done` / `error` |

Smoke test against a running host:

```bash
curl -s -X POST http://127.0.0.1:<port>/dsh-voice-llm/polish \
  -H 'content-type: application/json' \
  -d '{"text":"测试一下润色"}'
# {"ok":true,"text":"测试一下润色。","route":"deepseek-official/deepseek-chat","ms":1613}
```

## Failure behaviour

- ASR completely unavailable → the route throws (HTTP 502); the UI reports a failure and the draft is untouched.
- Cleanup fails, times out, or returns something implausible → **raw ASR text is kept**; never empty output, never invented text.
- ASR returns an empty string → `{ text: "" }` (the host convention for "no speech detected").
- Second-stage replace rejected (you edited the draft, switched session, a command chip rewrote it) → the raw text simply stays.
- Model download interrupted → the partial file is `.part`, verified, then renamed; a killed download never leaves a half-written `model.int8.onnx`.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `找不到 sherpa-onnx-node（可用 asrSherpaDir 指定）` | host install path not recognised | set `asrSherpaDir` to `<install>/resources/app/dsh/node_modules/sherpa-onnx-node` |
| `SenseVoice 模型缺失: <dir>` | model files missing | click 下载模型, or download both files into that directory |
| Mic does nothing, no error | stock mic UI still enabled, both claim the slot | make sure the `ui-voice-input` insert stays commented out |
| Hotkey does nothing | focus is inside a text field and the hotkey is not a modifier (e.g. `F9`) | modifiers (`Control`/`Alt`) work everywhere; letters are ignored while typing |
| Cleanup never happens | `lastRoute` is null — subscription lost `{global:true, prepend:true}` | keep the option; or use `llm-fixed` |
| First utterance slow (~1 s), later ones fast | cold model load | expected; the worker warms up on plugin start |
| `UNSUPPORTED_REASONING_EFFORT` in the log | the route has no `off` level (e.g. only low/high/max) | automatic — the plugin degrades to `low`; no action needed |

## Limits

- Hold-to-talk and dictation insert into the draft; only voice message sends, and only after the undo window.
- Single utterance at a time; sherpa recognizers are not thread-safe, so jobs are serialized.
- Dictation keeps one `getUserMedia` stream open and cuts it by silence — no streaming partial results inside a sentence.
- Provider `location` is reported as `cloud` (the host only accepts `host-local` or `cloud`), because audio may reach a cloud LLM for cleanup. The ASR stage itself is local.
- The SenseVoice model is ~229 MiB and intentionally not bundled.

## Layout

```
.
├─ package.json          dsh.bundle.patch + dsh.client
├─ cordis.patch.yml      inserts: speech-to-text / api-speech-to-text / voice-llm
├─ client.js             mic (conversation.input.right) + voice bar (conversation.input.activity)
└─ dsh/
   ├─ index.js           host-side plugin, zero npm deps (sherpa via createRequire); exports Config
   ├─ asr-process.mjs    spawns/kills the speech subprocess, restarts it after a crash
   ├─ asr-child.mjs      subprocess entry: loads SenseVoice + Silero VAD, serves loopback HTTP
   ├─ speech-server.mjs  the loopback HTTP service (bearer token, /transcribe, /vad/*)
   ├─ vad-decide.mjs     pure segment decision (hold/flush/discard) + VAD option clamping
   ├─ platform.mjs       supported-platform allowlist
   └─ README.md          per-option reference and log format
```

## Changelog

- **0.6.2**: Fixed a rare case where the cleanup model returned a meta reply such as "请提供需要校对的那段语音转写内容。" instead of the polished text, and that reply was inserted into the composer. Transcripts of 8 characters or fewer now skip cleanup entirely; meta replies on longer transcripts are discarded so the raw text stays.

## License

MIT.

---

中文说明见 [README.zh.md](README.zh.md).