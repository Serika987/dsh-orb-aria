<p align="center"><img src="docs/assets/ball.png" width="120" alt="Aria Orb floating ball"></p>

# Aria Orb (dsh-orb-aria)

English | [中文](README.md)

> **Unofficial fork**: Aria Orb is an unofficial fork of [dsh-orb](https://github.com/mini-yifan/dsh-orb-cordis), based on upstream `0.3.4`. It is not affiliated with, endorsed by, or connected to the original author or to DeepSeek AI.

## Why this fork?

Upstream dsh-orb keeps its voice features deliberately small today: the microphone follows the system default, recognition uses only the bundled local SenseVoice model, speech output is either the local model or Qwen with fixed voices and models, and there is no custom endpoint or third-party TTS (see upstream's [voice output design](https://github.com/mini-yifan/dsh-orb-cordis/blob/main/docs/09-voice-tts.md)).

We wanted to choose for ourselves **how the ball listens and how it speaks**, so we made Aria Orb: **everything from upstream stays the same — only the voice parts become selectable.**

## What is different?

| | Upstream dsh-orb 0.3.4 | Aria Orb |
|---|---|---|
| **Microphone** | System default only | Pick any physical microphone; wake-word spotting and voice input share it |
| **Speech recognition** | Bundled local SenseVoice only | Local SenseVoice, or hand phrases to DeepSeek Harness's official speech-recognition service |
| **Speech output** | Local model or Qwen, one of two | Pick any of five: local model, Qwen, **MiMo preset voices**, **custom endpoint**, **official speech synthesis** |
| **Everything else** | — | Identical to upstream: Computer Use, dual-track agents, the in-ball chat, the selection toolbar, multi-device interconnect and more |

The three new output backends in plain words:

- **MiMo**: speaks with Xiaomi MiMo V2.5 preset voices (冰糖, 茉莉, 苏打, 白桦, Mia, Chloe and more) as the audio streams in, and you can add a one-line style request such as "speak a little more cheerfully". Voice design and cloning are not supported. Needs your own Xiaomi MiMo API key.
- **Custom endpoint**: any TTS service that speaks the OpenAI `/audio/speech` protocol works — enter its URL and a voice (model name optional). Local or cloud; WAV or 16-bit PCM responses play.
- **Official speech synthesis**: reuses DeepSeek Harness's own TTS synthesizer and account, with no extra key. Your DSH needs the official `text-to-speech` service mounted.

Where to switch: **Settings → Floating ball → Voice**. Recognition is either "Plugin-local SenseVoice" or "Official speech-to-text"; the speech backend is one of the five; the microphone is chosen under "Microphone" and still follows the system by default. Anything you do not change stays as before, and existing voice settings files keep working. API keys are stored only in the local voice settings, as upstream does.

## Install

**Not yet published to npm or GitHub Releases** — build from source. The package name is `dsh-orb-aria`, so it will not overwrite upstream; do not use `dsh plugin add dsh-orb`, which is upstream's name.

```sh
pnpm install
pnpm build
pnpm --filter dsh-orb-aria run pack        # produces ./dsh-orb-aria-<version>.tgz
dsh plugin add ./dsh-orb-aria-<version>.tgz
```

Do not enable upstream and Aria Orb in the same DSH at once (both register the same plugins). Only Windows x64 has been exercised so far, and the clean-clone-to-tarball flow is not verified yet; see "Build from source" below for details.

## Relationship with upstream

Aria Orb follows [mini-yifan/dsh-orb-cordis](https://github.com/mini-yifan/dsh-orb-cordis); the fork's changes sit in the voice-related modules. It is not an official project and does not speak for upstream: report fork-specific problems in this repository's issues, and feel free to raise problems that also exist upstream there as well. Sync details are at the end of this document.

## The floating ball

On startup the plugin spawns its own helper (a pinned, verified Electron runtime in an isolated profile) and the ball appears at the right edge of the primary display, always on top.

- **Hover** expands the panel, **click** pins it, and it collapses when the pointer leaves. **Drag** moves the ball; dragging it beyond the left or right screen edge docks it into a thin sliver — hover again to slide it back.
- **Right-click** opens the menu: open the main window, open the floating-ball settings page inside that window, floating-ball agent settings and background agent settings (each track picks its own model and thinking level; **a track you never picked follows the main window's default model**, so an account-only profile with no API key works as-is), the coordinate-encoding toggle, and "Disable floating ball". The ball follows the official dsh process — when the official app exits, the ball exits with it.
- The panel carries the ball's conversation history with **History** and **New**, an **Access** chip (view-only / workspace edits / full access; full by default, applying to the ball's commands and the background sessions it dispatches), and a composer that wraps around the ball. When the agent asks you a question, the question card is answered right on the ball; if the helper disconnects, an unanswered question is handed back to the main window. History follows the main window's rules: of the blank conversations only the selected one is listed, **New inside a blank conversation does not add another one**, and the empty "untitled" conversations older versions left behind move to the system trash on the first launch after the update (recoverable).
- The transcript is rendered natively in the ball: streaming thinking / text / tool calls interleaved in arrival order, collapsible tool cards with parameters and results (terminal, diff, read, search, web), Shiki dual-theme highlighting, KaTeX math (`$…$`, `$$…$$`, `\(…\)`, `\[…\]`, the version the main window bundles, following the light/dark theme), copy buttons for user and assistant messages, and a per-turn token-usage pill.
- Appearance follows the main window: dark / light theme and interface language (Chinese / English) mirror the official appearance and language settings, including live switching.
- The ball avatar can be set to one of six built-in animated GIFs, or replaced with a custom GIF / PNG / WebP (4 MB cap), in main-window **Settings → Floating Ball**. The built-ins stay animated: the ball plays them whenever it is active, exactly like the shipped default. **More animations** at the end of that row opens the [dshgif.hicp.fun](https://dshgif.hicp.fun/) gallery — download a GIF there and load it with **Choose image**; a file over the cap now reports its own size.

## Voice

Speech is off until you turn it on: main-window **Settings → Floating ball → Voice** (the master switch ships off). Alongside the original local model and Qwen, Aria Orb makes both listening and speaking selectable.

- **Wake word.** Say **你好大肥鱼** while the ball is collapsed. It pins the panel and answers **我在呢**. The phrase, the reply, sensitivity, judging granularity and the 1.5 s cooldown are editable.
- **Voice input.** While the ball is pinned and idle, speak a command; it is transcribed when you stop and sent like a typed message. The microphone stays closed while the agent works, while a question card is waiting, and while the ball itself is talking — say **大肥鱼** to cut in, or **退下吧** to stop and unpin.
- **Microphone device.** Pick any active physical microphone; wake-word spotting and voice input share it. The default follows the system. The voice child enumerates devices live.
- **Recognition method.** Local SenseVoice, or official speech recognition: the phrase is cut locally by the VAD only, and transcription is delegated to DSH's `speechToText` service.
- **Speech backend.** Agent text, the wake reply, the dismiss reply and the question prompt all go to the selected backend. Five choices: **Local model** (default; Matcha Chinese/English voices, speed 1–3×), **Qwen** (Alibaba Cloud Bailian realtime TTS with your own API key, 48 voices, speed 0.5–2×), **MiMo** (Xiaomi MiMo V2.5 preset voices, streaming, your own MiMo API key, optional style instruction), **Custom endpoint** (any OpenAI-compatible `/audio/speech`, WAV or PCM 16-bit), and **Official speech synthesis** (DSH's `textToSpeech`, reusing the official synthesizer and account). All five share the volume slider (0–200%); each backend keeps its own voice/speed/style fields, so switching back does not lose them.
- **Models.** The wake model (about 9 MB) is the npm package `dsh-orb-kws`: npmmirror first, then registry.npmjs.org, then the GitHub release. The local TTS weights (about 197 MB) come from the Hugging Face mirror. Local recognition uses the SenseVoice model DeepSeek Harness already manages; official recognition and official speech output are managed by DSH.
- **Privacy.** By default microphone audio is decoded in a local subprocess and never leaves the machine. Only cloud backends you explicitly enable leave it: Qwen, MiMo (or the gateway you configure) and a custom TTS endpoint receive just the text to speak; official speech recognition sends the VAD-cut audio segments to DSH's `speechToText` service; official speech synthesis sends the text to DSH's `textToSpeech` service. Only enable services and endpoints you trust. API keys are stored locally the same way as the existing Qwen key.

## Dual-track agent architecture

The Computer Use agent inside the floating ball decides how every message is handled; there is no separate task classifier at runtime:

```mermaid
flowchart TD
    user["You speak to the floating ball"] --> orb["Computer Use Agent"]
    orb -->|"Visible GUI actions"| gui["13 GUI tools<br>executed in the current window"]
    orb -->|"Quick lookups: weather, news"| web["web_search / web_fetch<br>answered on the ball"]
    orb -->|"Dig through files, produce documents or websites"| bg["code_agent background session<br>queued, returns immediately"]
    bg -->|"Completion notice"| orb
```

- **Foreground track · Computer Use**: visible operations — opening apps, clicking buttons, filling forms, changing settings — are executed with GUI tools right in front of you, each step based on a live screenshot of the frontmost window. Quick lookups such as weather or news headlines stay on the ball too, answered directly with `web_search` / `web_fetch`.
- **Background track · Code Agent**: complex tasks — digging through files, producing documents, building a website — are dispatched through `code_agent` to a background standard session. Dispatch returns immediately; the ball tells you the background is running and you can keep chatting. When the background session ends and the ball is idle, the completion summary returns to the ball automatically, and the Computer Use agent decides the next move — keep clicking, dispatch more background work, or wrap up.

A background session is the same kind of session you create manually in the main window; it appears in the `dsh_orb` folder in the main-window sidebar, where you can open, continue, or stop it. Follow-up changes to the same deliverable go back to the same background session; unrelated new work opens another one. The conversation history, permissions, and per-track model settings are shared with the official dsh process — the ball reads and writes the same sessions as the main window.

## Computer Use

Every conversation on the ball runs Computer Use: the first message automatically attaches a screenshot of the frontmost app's visible windows, and another screenshot follows every action, including your mouse cursor, so the model always sees the latest screen state.

- While the agent operates, screenshots automatically omit the ball, the expanded panel, and the observation border, and clicks pass through the ball instead of landing on it; the observed window gets a glowing observation border marking what the agent is looking at. Outside of agent operations the ball is a normal window you can screenshot and record.
- Tool list: `click` (single/double/right click, hold modifiers), `input_text`, `scroll`, `hotkey`, `long_press`, `drag`, `wait`, `long_wait`, `screenshot` (saved to the Desktop and copied to the clipboard), `open_in_browser`, `open_in_finder`, `list_apps`, `open_app`.
- **macOS**: the first time you operate the screen, the system permission dialogs are attributed to **DeepSeek Harness** (desktop) or your terminal (`dsh web`) — authorize that process. The ball's onboarding layer walks you through Screen Recording and Accessibility.
- **Windows**: no system-permission onboarding is needed; windows running as administrator refuse to be clicked or typed into.
- Installing this plugin is the consent gate: the GUI tools never ask per click.

## How it works

```
DeepSeek Harness (official, unmodified)
└─ Electron shell (main window, dsh://open, single instance)
     └─ Host, spawned as a plain Node process (ELECTRON_RUN_AS_NODE=1)
          └─ dsh-orb-aria (Aria Orb) plugin
               ├─ host — sessions, permissions, models, web routes, helper lifecycle
               ├─ computer-use — 13 GUI tools + code_agent (Computer Use preset)
               └─ client-settings — the "Floating Ball" section in main-window settings

Helper (its own downloaded Electron, isolated userData)
├─ ball window, observation border
└─ data requests → authenticated loopback URL of the official Host
```

- One package to install: the `dsh-orb-aria` bundle assembles the host, the Computer Use plugin, the helper, and the settings page into itself at build time.
- The helper runtime is a stock Electron release pinned by SHA-256 (darwin/win32, arm64/x64), downloaded on first use and verified against the pinned hashes; it runs in its own `userData`, separate from the official app.
- The helper talks to the host over a loopback-only NDJSON socket authenticated with a random 32-byte token generated per launch, passed by environment variable — never argv, never written to disk. Authenticated URLs with official credentials never reach the helper.
- Watchdog: the helper exits when it loses the socket; the host restarts it at most three times. Computer Use in the main window keeps working even if the ball cannot start.

## Requirements

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness): the desktop app, or `dsh web` from the CLI. Built against dsh `0.1.7-rc.2`; the declared compatibility range is `>=0.1.7-rc.2 <0.3.0-0`.
- macOS (Apple Silicon / Intel) or Windows x64. Linux loads the plugin but does not create a ball — background code sessions still work.
- Node.js `^22.19.0 || >=24.0.0` and pnpm `11.7.0` (only for building from source).

### Build from source

Requires Node.js `^22.19.0 || >=24.0.0` and pnpm `11.7.0`.

```sh
pnpm install
pnpm build
pnpm --filter dsh-orb-aria run pack        # produces ./dsh-orb-aria-<version>.tgz
```

> `run` is not optional: a bare `pnpm pack` packs the workspace folder by its `files` list, so none of the bundled `node_modules` (`koffi`, `zod`, platform prebuilds) end up in the tarball. Also note that a full bundle assembly needs the same vendored artefacts upstream relies on: `packages/bundle/vendor/mesh` (see `packages/bundle/scripts/sync-mesh.mjs`) and `packages/desktop/native` (see `fetch-native` under `packages/desktop`). They are large generated artefacts and are not committed; prepare them with those scripts if your clone lacks them. The voice changes in this fork have so far been built and tested package-by-package on a development machine; **the full clean-clone-to-tarball flow has not been verified yet**.

Then add the tarball in the desktop app's plugin page, or:

```sh
dsh plugin add ./dsh-orb-aria-<version>.tgz
```

If a single profile has both upstream `dsh-orb` and this fork installed, enable only one of them: both register the same `orb-host` and other rows, and enabling both conflicts. The helper's Electron runtime is downloaded on first use of the ball and cached afterwards. While it downloads, or if it fails or is interrupted, a notice appears at the top of **Settings → Floating ball** in the main window; "Download again" resumes from the bytes already fetched.

## Development

```sh
pnpm typecheck   # tsc over all packages
pnpm test        # node:test suites + vitest suites (computer-use)
pnpm build       # build every package and assemble the bundle
```

The design documents this plugin was built from live in [docs/](docs/) — feasibility analysis, architecture, phased plan, and the running addendum of post-design revisions.

## Status and known limitations

- The **selection toolbar**: select text in any app to get Search / Translate / Send to AI. **Translate stays out of the conversation history** — it renders in the ball under a "not in the conversation" badge, survives collapse and reopen, and the model never sees it. See [docs/11-selection.md](docs/11-selection.md).
- Built and tested against dsh `0.1.7-rc.2`; newer dsh versions within the compatibility range may require re-verification. dsh `0.2.1-rc.1` no longer registers the `cwd` prompt variable, so the Computer Use persona must not reference it — the working directory arrives as runtime context instead.
- No floating ball on Linux; headless environments can still run background code sessions.
- The macOS permission dialogs name DeepSeek Harness or your terminal, not this plugin — that is how the OS attributes permissions to the process that hosts the agent.

- **Fork-specific**: only Windows x64 has been exercised in practice (physical microphone, official ASR, MiMo / custom / official TTS); the macOS paths are inherited from upstream and have not been separately verified. The MiMo and official TTS backends were verified with loopback fake servers / a fake service and unit tests; the development machine has no MiMo key, so no real billed call has been made. Try a short text first to confirm endpoint, voice and key before relying on them.
- **Known upstream issues**: open upstream issues (e.g. voice child ONNX thread usage, Bluetooth TTS truncation) are not addressed in Aria Orb yet; see the [upstream issue list](https://github.com/mini-yifan/dsh-orb-cordis/issues).

## Detailed changes

Technical notes on the changes from upstream `0.3.4`, for when you want implementation details or are troubleshooting.

### Voice input

- **Physical microphone picker**: choose any active capture device under **Settings → Floating ball → Voice → Microphone device**; the system default is still the default. Wake-word spotting and voice input share the selected device. Both the native Windows capture helper (WASAPI + AEC3) and the `node-cpal` fallback open devices by ID; the device list is enumerated by the voice child and refreshes when devices come and go.
- **Official speech recognition**: a new **Recognition method** choice. In official mode the plugin only cuts phrases with the local Silero VAD, turns each segment into canonical WAV and hands it to DSH's `speechToText` service, reusing the recognizer and account chosen in official settings (such as `deepseek-asr` or `sensevoice-local`). The bundled local SenseVoice recognizer remains available.

### Speech output

- **MiMo V2.5 preset voices (streaming)**: the new **MiMo** backend calls Xiaomi MiMo's OpenAI-chat-format streaming endpoint (`mimo-v2.5-tts`, `audio.format=pcm16`, SSE chunks, 24 kHz PCM16LE) and starts playing as soon as the first audio arrives. Only the official preset voices are offered (冰糖, 茉莉, 苏打, 白桦, Mia, Chloe, Milo, Dean, `mimo_default`), with an optional natural-language style instruction sent as the `user` message and never read aloud. **Voice design and voice cloning are not supported.** The API key is stored in the local voice settings (`orb-voice.json`) the same way as the existing Qwen key and is never logged; the endpoint defaults to the official one and can be pointed at a compatible gateway.
- **OpenAI-compatible custom TTS**: any service implementing `POST /audio/speech` can be configured with its URL, API key (optional), model, voice and response format (WAV / PCM 16-bit), with streaming playback and stop/cancel support. Unsupported bodies such as MP3 are rejected with a clear message.
- **Official speech synthesis**: a minimal bridge to DSH's official `textToSpeech` registry that reuses the official synthesizer, voice and account and only streams PCM playback; the official read-aloud UI is not enabled. It requires the current DSH to mount `text-to-speech` and `text-to-speech-deepseek` (or another official synthesizer); when none is mounted the settings page explains why it is unavailable.

### Unchanged

Local Matcha speech, Qwen speech, wake words, interjection and dismiss phrases, echo cancellation, Computer Use, dual-track agents and model selection all behave as before, and existing voice settings files are reused as-is. New output backends are selected only under **Settings → Floating ball → Voice → Speech backend**; the factory default is still the local model.

## Relationship to DeepSeek Harness

This repository is an unofficial derivative work built on top of [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness), dsh's open-source everything-is-a-plugin agent harness; sessions, plugins, tools, and the Web UI are all driven by it. This project modifies no upstream code — it installs like any third-party dsh plugin. To go deeper:

- [docs/01-analysis.md](docs/01-analysis.md) — feasibility and product decisions
- [docs/02-architecture.md](docs/02-architecture.md) — processes, packages, communication, security
- [packages/computer-use/README.md](packages/computer-use/README.md) — the GUI tools, coordinate encoding, and permission details

## Staying in sync with upstream

This repository points `upstream` at [mini-yifan/dsh-orb-cordis](https://github.com/mini-yifan/dsh-orb-cordis); the `main` branch carries the fork's commits. When upstream releases: `git fetch upstream --tags`, rebase or merge the fork onto the new `plugin-v*` tag, and run `pnpm typecheck` plus the tests. Conflicts cluster in `packages/voice/src/child.ts`, `packages/voice/src/settings.ts`, `packages/host/src/voice.ts`, `packages/client-settings/client.js` and the bundle scripts.

Aria Orb has no official relationship with the original repository and does not speak for upstream. Report fork-specific problems here; problems that also exist upstream can be raised there as well. Independent, low-risk pieces are welcome as separate upstream PRs.

## Acknowledgements

Thanks to mini-yifan and all dsh-orb-cordis contributors, and to the DeepSeek Harness community. Most of Aria Orb's code and design comes from upstream.

## License

[MIT](LICENSE). Upstream-derived code and assets are disclosed in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md). The fork's modifications are released under the same MIT licence, retaining the upstream copyright notice.

