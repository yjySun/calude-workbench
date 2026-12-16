# Claude Workbench

一个本地桌面客户端（macOS / Windows / Electron + Vue 3），本质是对本机 `claude` CLI（Claude Code）的可视化封装：左侧管理本地工作区与多个对话，右侧是结构化的聊天界面，不再需要为每个任务开一个终端窗口。

## 功能

- **工作区**：添加/移除本地文件夹作为工作区，数据保存在本机（macOS：`~/Library/Application Support/Claude Workbench`，Windows：`%APPDATA%\Claude Workbench`）。
- **多对话**：每个工作区下可以创建多个独立对话，自动用首条消息生成标题；基于 Claude CLI 的 session 机制续接上下文，重启应用后历史消息与上下文均可恢复。
- **结构化对话**：流式输出思考过程、Markdown 渲染（代码高亮）、工具调用卡片（参数、结果、状态），支持一键复制回答。
- **主题**：支持浅色 / 深色 / 跟随系统三种主题设置，可在侧边栏右上角切换并自动记忆。
- **侧边栏**：按项目（工作目录）分组的会话列表，支持会话搜索、相对时间显示、折叠项目、归档 / 取消归档会话、展开其余会话，以及运行中状态提示。
- **权限确认**：Claude 请求使用 Write / Bash 等工具时弹出确认卡片，可选「允许一次 / 本次会话始终允许 / 拒绝」。
- **会话控制**：支持选择模型（默认 / Opus / Sonnet / Haiku）、权限模式（标准 / 自动接受编辑 / 计划模式）、中途停止任务。
- **语音输入**：输入框支持点击麦克风录音并流式转为文字（边说边实时显示，再点一次结束并确认最终文本；Esc 取消），免 API Key：
  - macOS：基于系统语音识别，首次使用需授权麦克风与语音识别权限；
  - Windows：基于本地离线 whisper.cpp（内置 `ggml-small-q5_1` 模型），按停顿分段转写，首次使用需允许麦克风权限。
- **复用本机登录**：直接调用系统里的 `claude` CLI 及其配置、技能、MCP、登录态，无需在应用内再配 API Key。

## 环境要求

- macOS（Apple Silicon）或 Windows 10/11（x64）
- 已安装 Claude Code CLI（macOS：`claude` 在 `~/.local/bin`、`/opt/homebrew/bin`、`/usr/local/bin` 之一；Windows：native 安装的 `claude.exe` 或 npm 全局的 `claude.cmd`，也可通过 `CLAUDE_CLI_PATH` 指定）
- 开发：Node.js 24+、pnpm 10+

## 开发与构建

```bash
pnpm install
pnpm dev          # 开发模式运行（Windows 首次会自动下载语音资源）
pnpm typecheck    # 类型检查
pnpm build        # 构建 main / preload / renderer
pnpm dist         # 构建并打包 mac arm64 DMG 到 release/
pnpm dist:win     # 在 Windows 上构建并打包 NSIS 安装包 exe 到 release/
```

> 如果 Electron 二进制下载缓慢，可先设置镜像：
> `ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/" node node_modules/electron/install.js`

## 安装

**macOS**

1. 打开 `release/Claude-Workbench-0.1.0-arm64.dmg`，把 **Claude Workbench** 拖进「应用程序」。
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
    store.ts       JSON 文件持久化（index.json + sessions/<id>.json）
    speech/        语音识别平台实现（同一 IPC 契约）
      mac.ts       macOS：SpeechHelper.app + FIFO（系统语音）
      win.ts       Windows：渲染层采集 PCM → 分段 VAD → 本地 whisper.cpp
  preload/         通过 contextBridge 暴露受控的 window.api
  renderer/        Vue 3 界面（Sidebar / ChatView / MessageItem / ToolCard / PermissionDialog / Composer）
  shared/          主进程与渲染进程共享的类型定义
  native/          speech-helper：调用 macOS Speech 框架的 Swift 小工具（构建为 SpeechHelper.app）
scripts/           构建脚本（build-speech-helper.sh 编译 macOS 语音组件；fetch-whisper-win.mjs 准备 Windows 语音资源）
```

- 每个对话对应一个 `SessionRuntime`，首次发送消息时才启动 `claude` 子进程（通过 `pathToClaudeCodeExecutable` 指向本机 CLI），并使用流式输入模式保持多轮复用；应用重启后通过 `resume: claudeSessionId` 恢复上下文。
- 权限确认通过 SDK 的 `canUseTool` 回调转到渲染进程弹窗，等待用户选择。
- 渲染进程禁用 Node 集成，开启 `contextIsolation` 与 `sandbox`。
