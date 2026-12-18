<p align="center"><img src="docs/assets/ball.png" width="120" alt="Aria Orb 悬浮球"></p>

# Aria Orb（dsh-orb-aria）

[English](README.en.md) | 中文

> **非官方改版**：Aria Orb 是 [dsh-orb](https://github.com/mini-yifan/dsh-orb-cordis) 的非官方分支（fork），基于上游 `0.3.4` 修改，与原项目作者及 DeepSeek AI 均无隶属、认可或合作关系。

## 为什么有这个分支？

原版 dsh-orb 的语音功能目前比较克制：麦克风跟随系统默认，语音识别只用本地 SenseVoice，播报只能在本地模型和千问之间二选一，音色和模型都是固定的，也没有开放自定义接口或其它厂商的 TTS（参见上游的[语音播报设计](https://github.com/mini-yifan/dsh-orb-cordis/blob/main/docs/09-voice-tts.md)）。

我们想自己决定「用什么听、用什么说」，所以做了 Aria Orb：**原版的全部功能保持不变，只把语音这一块做成可选的。**

## 和原版有什么不同？

| | 原版 dsh-orb 0.3.4 | Aria Orb |
|---|---|---|
| **麦克风** | 只能跟随系统默认 | 可以指定任意一支物理麦克风，唤醒和语音输入共用 |
| **语音识别** | 只用插件自带的本地 SenseVoice | 本地 SenseVoice，或交给 DeepSeek Harness 的官方语音识别服务 |
| **语音播报** | 本地模型或千问，二选一 | 五种任选：本地模型、千问、**MiMo 预置音色**、**自定义接口**、**官方语音合成** |
| **其他功能** | — | 和原版完全一样：Computer Use、双轨 Agent、球内对话、划词工具条、多设备互联等全部保留 |

新增的三种播报方式，用大白话说：

- **MiMo**：用小米 MiMo V2.5 的预置音色朗读（冰糖、茉莉、苏打、白桦、Mia、Chloe 等），边生成边播放，还可以写一句风格要求，比如「用轻快一点的语气」。不支持音色设计或克隆。需要填自己的小米 MiMo API Key。
- **自定义接口**：只要你的 TTS 服务兼容 OpenAI 的 `/audio/speech`，填上地址、音色（模型名可选）就能用；本地服务或云端服务都行，返回 WAV 或 16 位 PCM 就能播。
- **官方语音合成**：直接复用 DeepSeek Harness 自己的官方 TTS 合成器和账号，不需要额外配 Key；前提是你的 DSH 已经挂载了官方 `text-to-speech` 服务。

在哪里切换？**设置 → 悬浮球 → 语音**。识别方式在「插件本地 SenseVoice」和「官方语音识别」之间选，播报方式在五种里选；麦克风在「麦克风设备」里指定，默认仍是跟随系统。没改的设置保持原样，原来的语音配置可以直接沿用。API Key 和原版一样，只保存在本机的语音配置里。

## 安装

**目前还没有发布到 npm 或 GitHub Releases**，需要从源码构建。包名是 `dsh-orb-aria`，不会覆盖原版；也请不要用 `dsh plugin add dsh-orb`，那是原版的名字。

```sh
pnpm install
pnpm build
pnpm --filter dsh-orb-aria run pack        # 生成 ./dsh-orb-aria-<版本>.tgz
dsh plugin add ./dsh-orb-aria-<版本>.tgz
```

同一个 DSH 里不要同时启用原版和 Aria Orb（两者会注册相同的插件）。目前只在 Windows x64 上实际验证过；从干净克隆到独立安装包的完整流程也还没有验证，详细步骤见下文「从源码构建安装」。

## 和上游的关系

Aria Orb 跟随 [mini-yifan/dsh-orb-cordis](https://github.com/mini-yifan/dsh-orb-cordis) 更新，改版内容集中在语音相关的几个模块。它不是官方项目，也不代表上游立场；发现改版自身的问题请提到本仓库的 issue，原版已有的问题欢迎同时反馈给上游。详细同步方法见文末。

## 悬浮球

启动后插件拉起自己的 helper（锁定并校验过的 Electron 运行时，独立 profile），球出现在主屏右沿，置顶。

- **悬停**展开面板，**单击**钉住，指针离开后收起。**拖动**移动球；拖出左右屏幕边缘后收成细条——再悬停即可滑回。
- **右键**打开菜单：打开主窗口、打开悬浮球设置（直接落到主窗口设置里的「悬浮球」页）、悬浮球 Agent 设置与后台 Agent 设置（两条轨各自选模型和思考强度；**没在球里选过的轨跟随主窗口的默认模型**，所以只登录账号、没配 API Key 也能直接用）、坐标编码开关、「停用悬浮球」。球跟着官方 dsh 进程走——官方应用退出，球随之退出。
- 面板里有球自己的对话历史（**历史**/**新建**）、**Access** 权限芯片（只读 / 工作区内修改 / 完全访问，默认完全访问，作用于球的命令和它派出的后台会话）、绕球折行的输入框。Agent 向你提问时，提问卡就在球上回答；helper 断开时，未回答的问题交回主窗口。对话历史与主窗口同一套规则：空白对话只显示当前那一个，**在空白对话里再点「新建」不会多出一个会话**；旧版本留下的那些空白「未命名对话」会在升级后自动移入系统回收站（可恢复）。
- 对话区是球内原生渲染：思考 / 正文 / 工具调用按到达顺序实时流式穿插，工具卡默认折叠、点开看参数与结果（终端、差异、读取、搜索、网页专属卡），Shiki 双主题高亮，KaTeX 公式排版（`$…$`、`$$…$$`、`\(…\)`、`\[…\]`，与主窗口同版本、随明暗主题），用户与回复消息各配复制按钮，旁边显示每轮 Token 用量。
- 外观跟随主窗口：暗色 / 浅色主题与界面语言（中文 / English）镜像官方「外观」「语言」设置，支持即时切换。
- 球头像可在主窗口**设置 → 悬浮球**里挑 6 张内置动图，或换成自定义 GIF / PNG / WebP（4 MB 以内）。内置动图保持动画：球处于活动状态时照常播放，与自带头像行为一致。内置动图末尾的**更多动图**直接打开 [dshgif.hicp.fun](https://dshgif.hicp.fun/) 图库，下载 GIF 后用「选择图片」换成自己的；文件超过上限时会直接说出它有多大。

## 语音

语音默认关着：主窗口**设置 → 悬浮球 → 语音**（总开关出厂关闭）。Aria Orb 在原有本地模型与千问之外，把听和说都做成了可选项。

- **唤醒词。** 球收起时喊 **你好大肥鱼**，面板展开并固定，本机回一句 **我在呢**。唤醒词、回复语、灵敏度、判定粒度和 1.5 秒冷却都能改。
- **语音输入。** 球固定且空闲时直接说指令，停顿后整段转成文字，走和打字发送同一条路径。Agent 干活、提问卡等待、球自己在播报时麦克风是关的——说 **大肥鱼** 可以插话，说 **退下吧** 立刻停止并取消固定。
- **麦克风设备。** 可指定任意一支已激活的物理麦克风，唤醒与语音输入共用；默认跟随系统。设备列表由语音子进程实时枚举。
- **识别方式。** 「本地 SenseVoice」或「官方语音识别」。官方模式只在本机用 VAD 切分语音，转写交给 DSH 的 `speechToText` 服务。
- **播报方式。** Agent 正文、唤醒回复语、退下回复语与提问提示语都会交给当前选中的后端。五种可选：**本地模型**（默认，Matcha 中英音色，语速 1–3×）、**千问**（阿里云百炼实时语音合成，自己的 API Key，48 个音色、语速 0.5–2×）、**MiMo**（小米 MiMo V2.5 预置音色流式播报，自己的 MiMo API Key，可选风格指令）、**自定义接口**（任意 OpenAI 兼容的 `/audio/speech`，WAV 或 PCM 16 位）、**官方语音合成**（DSH 的 `textToSpeech`，沿用官方合成器与账号）。五种共用「音量」（0–200%），各自的音色/语速/风格字段独立保存，切换回来不用重填。
- **模型。** 唤醒模型约 9 MB，是 npm 包 `dsh-orb-kws`：先取 npmmirror，再取 registry.npmjs.org，最后才回到 GitHub release。本地播报模型约 197 MB，走 Hugging Face 镜像。本地语音识别用 DeepSeek Harness 自己管理的那份 SenseVoice；官方识别与官方播报的模型/账号由 DSH 管理。
- **隐私。** 默认情况下麦克风音频在本机子进程里解码，不出机器。会离开本机的只有你主动启用的云端后端：千问、MiMo（或你填写的网关）、自定义 TTS 端点只发送要播报的文本；官方语音识别把切分后的音频段交给 DSH 的 `speechToText` 服务；官方语音合成把要朗读的文本交给 DSH 的 `textToSpeech` 服务。请只启用你信任的服务并填写可信端点。API Key 按上游原有方式保存在本机语音配置中。

## 双轨 Agent 架构

由球内的 Computer Use Agent 决定每条消息怎么处理，运行时没有独立的任务分类器：

```mermaid
flowchart TD
    user["你对悬浮球说话"] --> orb["Computer Use Agent"]
    orb -->|"看得见的 GUI 操作"| gui["13 个 GUI 工具<br>在当前窗口当场执行"]
    orb -->|"快问快答：天气、新闻"| web["web_search / web_fetch<br>球上直接回答"]
    orb -->|"翻文件、产出文档或网站"| bg["code_agent 后台会话<br>派出即返回"]
    bg -->|"完成通知"| orb
```

- **前台轨 · Computer Use**：看得见的操作——打开应用、点按钮、填表单、改设置——用 GUI 工具当着你的面执行，每一步都基于前台窗口的实时截图。天气、新闻这类快问快答也留在球上，用 `web_search` / `web_fetch` 直接回答。
- **后台轨 · Code Agent**：复杂任务——翻文件、产出文档、搭网站——经 `code_agent` 派给后台标准会话。派出立即返回，球会告诉你后台在跑，你可以继续聊。后台会话结束且球空闲时，完成摘要自动回到球里，Computer Use Agent 决定下一步——继续点击、再派后台，还是收尾。

后台会话和你在主窗口手动建的会话是同一种；它出现在主窗口侧栏的 `dsh_orb` 文件夹里，可以打开、继续或停止。同一产物的后续修改回到同一个后台会话，无关的新工作另开一个。对话历史、权限、两条轨的模型设置都与官方 dsh 进程共享——球读写的就是主窗口的那份会话。

## Computer Use

球上的每条对话都带 Computer Use：第一条消息自动附上前台应用可见窗口的截图，之后每个动作都跟一张新截图（含鼠标光标），模型始终看到最新屏幕状态。

- Agent 操作期间，截图自动排除球、展开面板和观察边框，点击穿透球而不是落在球上；被观察的窗口有一圈发光的观察边框，标出 Agent 正在看哪里。非操作期间球是普通窗口，截图录屏照常包含。
- 工具列表：`click`（单击/双击/右键，支持修饰键）、`input_text`、`scroll`、`hotkey`、`long_press`、`drag`、`wait`、`long_wait`、`screenshot`（存到桌面并复制到剪贴板）、`open_in_browser`、`open_in_finder`、`list_apps`、`open_app`。
- **macOS**：第一次操作屏幕时，系统权限弹窗的授权对象是 **DeepSeek Harness**（桌面版）或你的终端（`dsh web`）——请对那个进程授权。球内的引导层会带你完成「屏幕录制」和「辅助功能」两项授权。
- **Windows**：无需系统权限引导；以管理员运行的窗口拒绝被点击和输入。
- 安装本插件即授权：GUI 工具不会逐次点击询问。

## 工作原理

```
DeepSeek Harness（官方，不改）
└─ Electron 壳（主窗口、dsh://open、单实例）
     └─ Host，以纯 Node 进程拉起（ELECTRON_RUN_AS_NODE=1）
          └─ dsh-orb-aria（Aria Orb）插件
               ├─ host — 会话、权限、模型、web 路由、helper 生命周期
               ├─ computer-use — 13 个 GUI 工具 + code_agent（Computer Use preset）
               └─ client-settings — 主窗口「悬浮球」设置节

Helper（自带的下载版 Electron，独立 userData）
├─ 球窗口、观察边框
└─ 数据请求 → 官方 Host 的鉴权 loopback URL
```

- 只装一个包：`dsh-orb-aria` bundle 在构建时把 host、Computer Use 插件、helper 和设置页装配进自身。
- helper 运行时是官方原版 Electron 发布物，以 SHA-256 钉死（darwin/win32，arm64/x64），首次使用时下载并与钉死的哈希比对；运行在独立的 `userData`，与官方应用分开。
- helper 与 host 之间是只听 loopback 的 NDJSON socket，用每次启动随机生成的 32 字节 token 鉴权，只经环境变量传递——不进 argv、不落盘。带官方凭据的鉴权 URL 永远不交给 helper。
- 看门狗：socket 断开 helper 自行退出；host 最多重试 3 次。球起不来时，主窗口里的 Computer Use 仍然可用。

## 环境要求

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)：桌面版，或 CLI 的 `dsh web`。按 dsh `0.3.0-rc.1` 编译；声明的兼容范围是 `>=0.1.7-rc.2 <0.4.0-0`。
- macOS（Apple Silicon / Intel）或 Windows x64。Linux 会加载插件但不建球——后台代码会话仍可用。
- Node.js `^22.19.0 || >=24.0.0` 与 pnpm `11.7.0`（仅从源码构建时需要）。

### 从源码构建安装

需要 Node.js `^22.19.0 || >=24.0.0` 与 pnpm `11.7.0`。

```sh
pnpm install
pnpm build
pnpm --filter dsh-orb-aria run pack        # 生成 ./dsh-orb-aria-<version>.tgz
```

> `run` 不能省。不带 `run` 的 `pnpm pack` 只按 `files` 字段打包工作区目录，捆绑的 `node_modules`（`koffi`、`zod` 与各平台预构建）不会进 tarball。另请留意：完整装配 bundle 需要上游同样依赖的 `packages/bundle/vendor/mesh`（见 `packages/bundle/scripts/sync-mesh.mjs`）与 `packages/desktop/native`（见 `packages/desktop` 的 `fetch-native`），这两份大体积产物不入库；若你的克隆里还没有，请先按对应脚本准备。本仓库的语音改版目前只在开发机上通过逐包构建验证，**从干净克隆到独立 tarball 的全流程尚未验证**。

然后在桌面版插件页添加这个 tarball，或者：

```sh
dsh plugin add ./dsh-orb-aria-<version>.tgz
```

如果同一个 profile 里同时装着上游 `dsh-orb` 与本改版，请只启用其中一个：两者注册相同的 `orb-host` 等行，同时启用会冲突。首次使用悬浮球时会下载 helper 的 Electron 运行时，之后缓存复用；下载期间、失败或被中途打断时，主窗口 **设置 → 悬浮球** 顶部会显示提示卡片，点「重新下载」可续传。

## 开发

```sh
pnpm typecheck   # 各包 tsc 检查
pnpm test        # node:test 套件 + computer-use 的 vitest 套件
pnpm build       # 构建全部包并装配 bundle
```

本插件的设计文档在 [docs/](docs/)——可行性分析、架构、分阶段实施与持续追加的修订记录。

## 状态与已知限制

- **划词工具条**：在任意应用里选中文字后出现搜索 / 翻译 / 发给 AI 三个动作。**翻译不进对话历史**——它显示在悬浮球里、带「未计入对话」标记，收起再展开仍在，但模型看不到它。细节见 [docs/11-selection.md](docs/11-selection.md)。
- 按 dsh `0.3.0-rc.1` 构建与测试；兼容范围内的新版 dsh 可能需要重新验证。dsh `0.2.1-rc.1` 不再注册 `cwd` 提示词变量，Computer Use 的 persona 因此不能再引用它——工作目录改由运行时上下文给出；dsh `0.3.0-rc.1` 起模型目录改读 `modelController.catalog()`，会话插件记录改用 `@deepseek-ai/dsh-session-store` 的 `appendPluginRecord`。
- Linux 上没有悬浮球；无显示器的环境仍可跑后台代码会话。
- macOS 权限弹窗写的是 DeepSeek Harness 或终端，不是本插件——权限归属承载 Agent 的进程，这是系统行为。

- **Aria Orb 改版特有**：目前只在 Windows x64 上实际运行验证过（物理麦克风、官方 ASR、MiMo/自定义/官方 TTS）；macOS 路径沿用上游代码，未单独验证。MiMo 与官方 TTS 的后端代码通过回环假服务器/假服务与单元测试验证，开发机未配置 MiMo Key，因此未做过真实计费调用；首次使用请先在小文本上确认端点、音色与 Key 可用。
- **上游已知问题**：上游的开放 issue（如语音子进程 ONNX 线程占用、蓝牙 TTS 截断等）在 Aria Orb 中尚未处理，见 [上游 issue 列表](https://github.com/mini-yifan/dsh-orb-cordis/issues)。

## 详细改动说明

以下是相对上游 `0.3.4` 的技术细节，想了解实现或排查问题时再看。

### 语音输入

- **物理麦克风选择**：在「设置 → 悬浮球 → 语音 → 麦克风设备」里选择任意已激活的录音设备，默认仍跟随系统；唤醒与语音输入使用同一支麦克风。Windows 原生采集助手（WASAPI + AEC3）与 `node-cpal` 回退路径都按设备 ID 打开，设备列表由语音子进程枚举，插拔后自动刷新。
- **官方语音识别**：新增「识别方式」选项。选「官方语音识别」时，插件只用本地 VAD（Silero）切分语音，每段转成规范 WAV 后交给 DSH 的 `speechToText` 服务，沿用官方设置里选定的识别器与账号（如 `deepseek-asr` 或 `sensevoice-local`）；也可继续使用插件自带的本地 SenseVoice。

### 语音播报

- **MiMo V2.5 预置音色（流式）**：新增「MiMo」播报方式，调用小米 MiMo 的 OpenAI 聊天格式流式接口（`mimo-v2.5-tts`，`audio.format=pcm16`，SSE 分片，24 kHz PCM16LE），首块音频到达即开始播放。仅支持官方预置音色（冰糖、茉莉、苏打、白桦、Mia、Chloe、Milo、Dean、`mimo_default`），可选填自然语言风格指令（放在 `user` 消息里，不会被朗读）；**不提供**音色设计与音色克隆。API Key 与原有千问 Key 一样保存在本机语音设置（`orb-voice.json`）中，不写入日志；接口地址默认官方，可改为兼容网关。
- **OpenAI 兼容自定义 TTS**：可填写任意兼容 `POST /audio/speech` 的服务地址、API Key（可留空）、模型名、音色与返回格式（WAV / PCM 16 位），支持流式播放与停止取消；MP3 等不支持的返回格式会给出明确提示。
- **官方语音合成**：最小化接入 DSH 官方 `textToSpeech` 注册表，沿用官方设置里的合成器、音色与账号，只做 PCM 流式播放，不启用官方朗读 UI。需要当前 DSH 挂载了 `text-to-speech` 与 `text-to-speech-deepseek`（或其它官方合成器）；未挂载时设置页会显示不可用原因。

### 原样保留

本地 Matcha 播报、千问播报、唤醒词、插话与退下口令、回声过滤、Computer Use、双轨 Agent、模型选择等原有功能与设置均保持不变，旧的语音配置文件可以直接沿用。新增的播报方式只在「设置 → 悬浮球 → 语音 → 播报方式」里选择，出厂默认仍是本地模型。

## 与 DeepSeek Harness 的关系

本仓库是在 [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) 之上构建的非官方衍生作品。dsh 是 DeepSeek 开源的 everything-is-a-plugin Agent 框架，会话、插件、工具与 Web UI 全部由它驱动。本项目不改任何上游代码——像普通第三方 dsh 插件一样安装。想深入了解：

- [docs/01-analysis.md](docs/01-analysis.md) — 可行性与产品决定
- [docs/02-architecture.md](docs/02-architecture.md) — 进程、包、通信、安全
- [packages/computer-use/README.md](packages/computer-use/README.md) — GUI 工具、坐标编码与权限细节

## 与上游同步

本仓库以 `upstream` 指向 [mini-yifan/dsh-orb-cordis](https://github.com/mini-yifan/dsh-orb-cordis)，`main` 分支承载改版提交。上游发版后：`git fetch upstream --tags`，把改版 rebase 或 merge 到新的 `plugin-v*` tag 上并运行 `pnpm typecheck` 与测试。冲突热点集中在 `packages/voice/src/child.ts`、`packages/voice/src/settings.ts`、`packages/host/src/voice.ts`、`packages/client-settings/client.js` 与 bundle 脚本。

本改版与原仓库没有官方关系，也不代表上游立场。发现改版自身的问题请提到本仓库的 issue；确认是上游也存在的问题可同时反馈给上游。也欢迎把其中独立、低风险的部分单独整理成 PR 回馈上游。

## 致谢

感谢 mini-yifan 及 dsh-orb-cordis 的所有贡献者，以及 DeepSeek Harness 社区。Aria Orb 的绝大部分代码与设计来自上游项目。

## 许可证

[MIT](LICENSE)。上游衍生的代码与素材在 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) 中披露。Aria Orb 的改版部分同样以 MIT 许可证发布，并保留上游版权声明。

