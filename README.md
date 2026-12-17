# Claude Workbench

一个本地桌面客户端（macOS / Windows / Electron + Vue 3），本质是对本机 `claude` CLI（Claude Code）的可视化封装：左侧管理本地工作区与多个对话，右侧是结构化的聊天界面，不再需要为每个任务开一个终端窗口。

## 功能

- **工作区**：添加/移除本地文件夹作为工作区，数据保存在本机（macOS：`~/Library/Application Support/Claude Workbench`，Windows：`%APPDATA%\Claude Workbench`）。
- **多对话**：每个工作区下可以创建多个独立对话，自动用首条消息生成标题；基于 Claude CLI 的 session 机制续接上下文，重启应用后历史消息与上下文均可恢复。
- **结构化对话**：流式输出思考过程、Markdown 渲染（代码高亮）、工具调用卡片（参数、结果、状态），支持一键复制回答。
- **主题**：支持浅色 / 深色 / 跟随系统三种主题设置，可在侧边栏右上角切换并自动记忆。
- **侧边栏**：按项目（工作目录）分组的会话列表，支持会话搜索、相对时间显示、折叠项目、归档 / 取消归档项目与会话、展开其余会话，以及运行中状态提示。
- **权限确认**：Claude 请求使用 Write / Bash 等工具时弹出确认卡片，可选「允许一次 / 本次会话始终允许 / 拒绝」。
- **会话控制**：支持选择模型（默认 / Opus / Sonnet / Haiku）、权限模式（标准 / 自动接受编辑 / 计划模式）、中途停止任务。
- **源代码管理**：无需切到 VS Code，聊天页右上角对比图标（或 `⌘⇧G` / `Ctrl+Shift+G`）即可打开源代码管理面板，像 VS Code 一样分「暂存的更改 / 更改」两组以目录树展示新增、修改、删除、重命名、未跟踪与冲突文件；点击文件查看逐行 diff（新旧行号与增删高亮），支持单文件或整组暂存 / 取消暂存、单文件或一键放弃全部未暂存改动（未跟踪文件会被删除，操作前弹窗确认），面板打开时自动轮询并在对话回合结束后刷新；底部可直接提交全部改动或提交并推送；若推送时远端已有领先提交，会自动拉取合并（rebase）后重试推送，发生冲突时保留本地提交并提示手动处理。
- **Git 时间线**：聊天页右上角时钟图标（或 `⌘⇧H` / `Ctrl+Shift+H`）打开时间线面板，像 VS Code 时间线一样沿提交线查看项目历史：提交信息单行展示、超出省略，鼠标悬停弹出详情卡片（作者、相对时间与完整时间、完整提交信息与正文、改动文件数与增删行统计、分支 / 远程 / 标签标记、短哈希复制、在 GitHub 等远程仓库网页打开）；可切换「当前分支 / 全部分支」，支持按提交信息、作者或哈希筛选；点击提交展开当次改动的文件列表（新增、修改、删除、重命名按状态着色），点击文件查看该次提交中的逐行 diff，支持加载更多历史提交，并在提交、切换分支或对话回合结束后自动刷新；顶部「拉取」按钮可将远端更新同步到本地，支持「拉取当前分支」（从上游合并）与「拉取全部分支」（fetch 所有远端并快进本地分支），与 VS Code 的 Pull 体验一致。
- **内置终端**：聊天页右上角终端按钮或 `Ctrl + \`` 在窗口底部打开终端面板，基于 `node-pty` + `xterm.js` 提供真正的伪终端（TTY）：直接在工作区目录执行任意命令并实时查看日志，支持 ANSI 色彩、光标定位与全屏刷新（Turborepo 等交互式 TUI 可正常显示并可用键盘交互）、多标签页、命令历史、尺寸自适应、拖动顶边调整高度 / 双击顶边或点按钮最大化与还原、停止长驻进程、`cd` / `clear` 内建命令，以及一键运行 `package.json` 中的脚本；关闭面板后终端进程与输出仍保留。
- **语音输入**：输入框支持点击麦克风录音并流式转为文字（边说边实时显示，再点一次结束并确认最终文本；Esc 取消），免 API Key：
  - macOS：基于系统语音识别，首次使用需授权麦克风与语音识别权限；
  - Windows：基于本地离线 whisper.cpp（内置 `ggml-small-q5_1` 模型），按停顿分段转写，首次使用需允许麦克风权限。
- **复用本机登录**：直接调用系统里的 `claude` CLI 及其配置、技能、MCP、登录态，无需在应用内再配 API Key。
- **Claude 中转站切换**：侧边栏底部「中转站」入口可管理多个 Claude 中转站 / API 配置，一键切换并写入本机 `~/.claude/settings.json` 的 `env`（保留 `model` / `theme` 等其他设置），切换后后续对话自动使用新配置；有对话正在执行时会先拦截，避免运行中切换配置。配置项支持名称、Base URL、认证字段（`ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_API_KEY`）与 API Token、模型映射（Sonnet / Opus / Fable / Haiku / Subagent 的显示名称、实际请求模型与 1M 声明，支持一键填充全部角色）以及额外环境变量；保存前后均可一键测试连接，也可选择「不使用任何中转站」清除中转站环境变量、恢复 Claude 默认配置 / 本机登录态。

## 环境要求

- macOS 13+（Apple Silicon 或 Intel）或 Windows 10/11（x64）
- 已安装 Claude Code CLI（macOS：`claude` 在 `~/.local/bin`、`/opt/homebrew/bin`、`/usr/local/bin` 之一；Windows：native 安装的 `claude.exe` 或 npm 全局的 `claude.cmd`，也可通过 `CLAUDE_CLI_PATH` 指定）
- 开发：Node.js 24+、pnpm 10+

## 开发与构建

```bash
pnpm install
pnpm dev            # 开发模式运行（Windows 首次会自动下载语音资源）
pnpm typecheck      # 类型检查
pnpm build          # 构建 main / preload / renderer

# macOS 打包（产物在 release/）
pnpm dist:mac       # 同时打包 arm64（Apple Silicon）+ x64（Intel）两个 DMG
pnpm dist:mac:arm64 # 仅打包 Apple Silicon DMG
pnpm dist:mac:x64   # 仅打包 Intel Mac DMG

# Windows 打包（在 Windows 上执行）
pnpm dist:win       # 构建并打包 NSIS 安装包 exe 到 release/
```

> 如果 Electron 二进制下载缓慢，可先设置镜像：
> `ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/" node node_modules/electron/install.js`

### macOS 打包说明（Apple Silicon / Intel 双架构）

- **产物**：`release/Claude-Workbench-<version>-arm64.dmg`（Apple Silicon）和 `release/Claude-Workbench-<version>-x64.dmg`（Intel Mac）。
- **交叉打包**：在 Apple Silicon Mac 上可以直接执行 `pnpm dist:mac:x64` 打出 Intel 版，不需要 Intel 机器；反过来 Intel Mac 也能用同样方式打 arm64 版。首次交叉打包会下载目标架构的 Electron 二进制（约 100MB，缓存在 `~/Library/Caches/electron`）。
- **国内网络建议走镜像**（避免卡在 Electron 下载）：
  ```bash
  ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/" \
  ELECTRON_BUILDER_BINARIES_MIRROR="https://npmmirror.com/mirrors/electron-builder-binaries/" \
  pnpm dist:mac
  ```
- **依赖准备**：`package.json` 的 `pnpm.supportedArchitectures` 已配置为 `os: [current]`、`cpu: [current, x64]`，因此 `pnpm install` 会同时安装 `@anthropic-ai/claude-agent-sdk` 的 `darwin-arm64` 与 `darwin-x64` 原生包（Intel Mac 上只装 x64）。打包时 `electron-builder.yml` 的 `files` 规则会按目标架构只保留对应的一份 SDK 二进制（例如 arm64 包里不会带 darwin-x64）。注意：修改该配置后需要重新执行一次 `pnpm install`。
- **语音组件**：`pnpm dist:mac*` 会先执行 `prepare:speech` → `scripts/build-speech-helper.sh`，用 `swiftc` 分别编译 `arm64` 和 `x86_64` 后通过 `lipo` 合并为通用二进制（最低系统 `macOS 13.0`，与 Electron 45 一致），两个 DMG 共用同一个 `SpeechHelper.app`。
- **终端组件**：终端依赖 `node-pty`（原生模块，N-API 预编译）与 `@xterm/xterm`（纯 JS，打包进渲染层）。`electron-builder.yml` 已通过 `asarUnpack` 将 `node-pty` 解包；若 `spawn-helper` 缺少可执行权限，主进程启动时会自动补上。
- **验证产物**：
  ```bash
  # 语音组件应为 x86_64 + arm64 通用二进制
  lipo -info "release/mac/Claude Workbench.app/Contents/Resources/bin/SpeechHelper.app/Contents/MacOS/speech-helper"
  # 打包后的 app 主程序架构：arm64 版为 arm64，Intel 版为 x86_64
  file "release/mac/Claude Workbench.app/Contents/MacOS/Claude Workbench"
  file "release/mac-arm64/Claude Workbench.app/Contents/MacOS/Claude Workbench"
  # 检查 SDK 原生二进制是否对应目标架构（x64 包只有 darwin-x64，arm64 包只有 darwin-arm64）
  ls "release/mac/Claude Workbench.app/Contents/Resources/app.asar.unpacked/node_modules/@anthropic-ai/"
  ls "release/mac-arm64/Claude Workbench.app/Contents/Resources/app.asar.unpacked/node_modules/@anthropic-ai/"
  ```
- **测试 Intel 版**：在 Apple Silicon Mac 上安装 Rosetta 2（`softwareupdate --install-rosetta`）后可直接打开 x64 版；正式验证建议在 Intel Mac 上安装测试。
- **Intel Mac 上的本机 CLI**：应用会探测 `/usr/local/bin/claude`（Intel 版 Homebrew 的默认路径），用 npm 全局安装的 x64 `claude` 也可以正常工作。

## 安装

**macOS**

1. 按芯片选择安装包：Apple Silicon 打开 `release/Claude-Workbench-0.1.0-arm64.dmg`，Intel Mac 打开 `release/Claude-Workbench-0.1.0-x64.dmg`，把 **Claude Workbench** 拖进「应用程序」。
2. 由于安装包未做 Apple 公证，首次打开若提示“无法验证开发者”，请在「应用程序」中右键 → 打开；或执行：
   ```bash
   xattr -cr "/Applications/Claude Workbench.app"
   ```

**Windows**

1. 运行 `release/Claude-Workbench-Setup-0.1.0-x64.exe`，按向导完成安装。
2. 安装包未签名，首次运行若出现 SmartScreen 提示，点击「更多信息」→「仍要运行」。

## 架构简述

```
src/
  main/            Electron 主进程
    index.ts       窗口、IPC、工作区/会话管理、claude 路径探测
    claude.ts      SessionRuntime：封装 @anthropic-ai/claude-agent-sdk
                   将 stream-json 事件归一化为消息/工具调用块，处理权限回调与中断
    claudeSpawn.ts Windows npm 版 .cmd CLI 的启动适配
    terminal.ts    内置终端：基于 node-pty 派生真实 TTY 进程，流式输出、窗口尺寸同步与脚本检测
    store.ts       JSON 文件持久化（index.json + sessions/<id>.json）
    speech/        语音识别平台实现（同一 IPC 契约）
      mac.ts       macOS：SpeechHelper.app + FIFO（系统语音）
      win.ts       Windows：渲染层采集 PCM → 分段 VAD → 本地 whisper.cpp
  preload/         通过 contextBridge 暴露受控的 window.api
  renderer/        Vue 3 界面（Sidebar / ChatView / MessageItem / ToolCard / PermissionDialog / Composer / SourceControlPanel / GitTimelinePanel）
  shared/          主进程与渲染进程共享的类型定义
  native/          speech-helper：调用 macOS Speech 框架的 Swift 小工具（构建为 SpeechHelper.app）
scripts/           构建脚本（build-speech-helper.sh 编译 macOS 语音组件；fetch-whisper-win.mjs 准备 Windows 语音资源）
```

- 每个对话对应一个 `SessionRuntime`，首次发送消息时才启动 `claude` 子进程（通过 `pathToClaudeCodeExecutable` 指向本机 CLI），并使用流式输入模式保持多轮复用；应用重启后通过 `resume: claudeSessionId` 恢复上下文。
- 权限确认通过 SDK 的 `canUseTool` 回调转到渲染进程弹窗，等待用户选择。
- 渲染进程禁用 Node 集成，开启 `contextIsolation` 与 `sandbox`。
