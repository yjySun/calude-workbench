export type PermissionMode = 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions'

export interface ModelOption {
  value: string
  displayName: string
  description: string
  resolvedModel?: string
}

export interface Workspace {
  id: string
  name: string
  path: string
  createdAt: number
  archived?: boolean
}

/** 最近添加过的项目目录，用于快速重新添加 */
export interface RecentWorkspace {
  name: string
  path: string
  lastUsedAt: number
}

export interface SessionMeta {
  id: string
  workspaceId: string
  title: string
  claudeSessionId?: string
  model?: string
  permissionMode: PermissionMode
  /** 在所属工作区内的手动排序值（升序） */
  order?: number
  createdAt: number
  updatedAt: number
  archived?: boolean
  /** SDK 累计花费基线（用于计算每轮增量，勿在界面展示） */
  cumCostUsd?: number
  /** SDK 累计 token 基线（用于计算每轮增量，勿在界面展示） */
  cumTokens?: number
}

export type ThemeSource = 'light' | 'dark' | 'system'

export interface TextBlock {
  type: 'text'
  text: string
}

export interface ThinkingBlock {
  type: 'thinking'
  thinking: string
}

export interface ToolUseBlock {
  type: 'tool_use'
  id: string
  name: string
  input: Record<string, unknown>
  status: 'running' | 'done' | 'error' | 'denied'
  result?: string
  /** AskUserQuestion 的用户回答：问题文本 -> 回答 */
  answers?: Record<string, string>
}

export type Block = TextBlock | ThinkingBlock | ToolUseBlock

/** 用户消息中的图片附件（data URL 形式，便于直接展示与发送） */
export interface ImageAttachment {
  id: string
  mediaType: string
  /** data:image/...;base64,... */
  dataUrl: string
  name?: string
}

/** 用户消息中粘贴的本地文件附件（以本地路径引用，由 Claude 按需读取） */
export interface FileAttachment {
  id: string
  name: string
  /** 本地绝对路径（剪贴板无路径时已先保存到应用数据目录） */
  path: string
  size?: number
}

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  blocks: Block[]
  /** 用户消息在 Claude SDK 会话记录里的 UUID，用于编辑后从该消息之前恢复上下文 */
  sdkUuid?: string
  /** 用户消息附带的图片 */
  images?: ImageAttachment[]
  /** 用户消息附带的本地文件 */
  files?: FileAttachment[]
  createdAt: number
  model?: string
  durationMs?: number
  /** 本轮费用（美元，非累计） */
  costUsd?: number
  /** 本轮 token 总数（含输入、输出与缓存） */
  tokens?: number
  stopReason?: string
  isError?: boolean
  errorText?: string
}

/** 单轮对话的花费与 token 用量，用于按天/周统计 */
export interface UsageEntry {
  /** 该轮完成时的时间戳（毫秒） */
  t: number
  costUsd: number
  tokens: number
}

/** 工作区目录的 git 分支信息 */
export interface GitStatus {
  /** 目录是否位于 git 仓库内 */
  isGit: boolean
  /** 当前分支名；detached HEAD 时为 null */
  current: string | null
  /** detached HEAD 时的短 commit id */
  detachedSha?: string
  /** 本地分支列表（按最近提交时间排序） */
  branches: string[]
  /** 远程分支列表（形如 origin/feature，已排除 * /HEAD；按最近提交时间排序） */
  remoteBranches: string[]
  /** 是否有未提交的改动 */
  dirty: boolean
  /** 未提交改动的文件数量 */
  changedFiles: number
  /** 本地领先上游远程的提交数（无上游时为 0） */
  ahead: number
  /** 上游远程领先本地的提交数（无上游或未 fetch 时可能为 0） */
  behind: number
}

/** 单个改动文件的状态 */
export type GitChangeStatus =
  | 'modified'
  | 'added'
  | 'deleted'
  | 'renamed'
  | 'untracked'
  | 'conflicted'

/** 源代码管理面板里的一个改动文件 */
export interface GitChange {
  /** 相对工作区根目录的路径（使用 / 分隔） */
  path: string
  /** 重命名前的旧路径（status === 'renamed' 时存在） */
  origPath?: string
  status: GitChangeStatus
}

/** 工作区改动列表，按暂存区 / 工作区两组返回 */
export interface GitChanges {
  isGit: boolean
  staged: GitChange[]
  unstaged: GitChange[]
}

export interface GitDiffLine {
  kind: 'add' | 'del' | 'ctx'
  text: string
}

export interface GitDiffHunk {
  /** 形如 @@ -1,3 +1,4 @@ 的分块头 */
  header: string
  lines: GitDiffLine[]
}

/** 单个文件的 diff 内容 */
export interface GitFileDiff {
  path: string
  staged: boolean
  status: GitChangeStatus
  binary: boolean
  /** 无逐行差异时的说明（例如纯重命名、空文件） */
  note?: string
  hunks: GitDiffHunk[]
  truncated?: boolean
}

/** 一键提交（可选推送）的结果 */
export interface GitCommitResult {
  /** 新提交的短哈希 */
  hash: string
  /** 当前分支名 */
  branch: string
  /** 本次使用的提交信息 */
  message: string
  /** 是否已推送到远程 */
  pushed: boolean
  /** 本次提交的文件数量 */
  files: number
  /** 推送前远程有新提交，已自动拉取合并后再推送 */
  autoPulled?: boolean
  /** 本次没有新提交，只拉取了远程更新（本地没有领先提交、仅落后远程） */
  pulledOnly?: boolean
}

/** Git 时间线拉取范围：current 当前分支；all 全部分支 */
export type GitPullScope = 'current' | 'all'

export type GitPullBranchStatus = 'updated' | 'up-to-date' | 'skipped' | 'conflict' | 'failed'

/** 单个分支的拉取结果 */
export interface GitPullBranchOutcome {
  branch: string
  status: GitPullBranchStatus
  /** 拉取前落后上游的提交数 */
  behind?: number
  /** 额外说明（例如跳过原因或失败详情） */
  message?: string
}

/** 拉取远程更新的结果 */
export interface GitPullResult {
  scope: GitPullScope
  /** 是否执行了 fetch 所有远程 */
  fetched: boolean
  /** 当前分支名；detached HEAD 时为 null */
  current: string | null
  branches: GitPullBranchOutcome[]
  /** 是否有本地分支被更新 */
  updated: boolean
  /** 是否有分支产生冲突，需要解决后提交 */
  conflict: boolean
  /** 可直接展示给用户的汇总文案 */
  summary: string
}

/** Git 时间线：提交上的引用（HEAD、本地分支、远程分支、标签） */
export interface GitCommitRef {
  /** 引用名称（已去掉 refs/heads/ 等前缀） */
  name: string
  type: 'head' | 'branch' | 'remote' | 'tag'
}

/** Git 时间线里的一条提交 */
export interface GitCommit {
  /** 完整哈希 */
  hash: string
  /** 短哈希 */
  shortHash: string
  /** 父提交哈希列表（合并提交有多个） */
  parents: string[]
  authorName: string
  authorEmail: string
  /** 作者时间（毫秒时间戳） */
  authoredAt: number
  /** 提交标题（第一行） */
  subject: string
  /** 提交正文（去除首尾空行） */
  body?: string
  /** 指向该提交的引用 */
  refs: GitCommitRef[]
}

export type GitLogScope = 'head' | 'all'

/** Git 时间线：分页提交历史 */
export interface GitLog {
  isGit: boolean
  scope: GitLogScope
  /** 查看的指定分支（不修改工作区所在分支）；scope 为 head 且查看非当前分支时存在 */
  ref?: string
  commits: GitCommit[]
  /** 是否还有更早的提交可加载 */
  hasMore: boolean
  /** 由远程仓库地址转换得到的网页地址（例如 https://github.com/user/repo），无远程时省略 */
  webUrl?: string
}

/** 某次提交改动的文件列表 */
export interface GitCommitFiles {
  hash: string
  files: GitChange[]
}

/** 某次提交的改动统计 */
export interface GitCommitStats {
  hash: string
  /** 改动的文件数量 */
  files: number
  /** 新增行数 */
  insertions: number
  /** 删除行数 */
  deletions: number
}

/** 获取提交历史的选项 */
export interface GitLogOptions {
  limit?: number
  skip?: number
  /** false：仅当前分支（HEAD）或指定 ref；true：所有分支与标签 */
  all?: boolean
  /** 查看指定分支（本地或远程）的提交记录，仅 all 不为 true 时生效 */
  ref?: string
}

/** 模型请求遇到可重试错误、SDK 正在自动重试时的状态（仅用于界面提示） */
export interface ModelRetryNotice {
  attempt: number
  maxRetries: number
}

export interface SessionState extends SessionMeta {
  running: boolean
  error?: string
  retry?: ModelRetryNotice
}

export interface PermissionRequest {
  requestId: string
  sessionId: string
  toolName: string
  input: Record<string, unknown>
  title?: string
  decisionReason?: string
  blockedPath?: string
  createdAt: number
}

export interface ClaudeProvider {
  id: string
  name: string
  /** 写入 ~/.claude/settings.json 的 env 字段（如 ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN） */
  env: Record<string, string>
  createdAt: number
  updatedAt: number
}

export interface ClaudeProviderInput {
  name: string
  env: Record<string, string>
}

export interface ClaudeProviderState {
  providers: ClaudeProvider[]
  currentId: string | null
  settingsPath: string
}

export interface ProviderTestResult {
  ok: boolean
  message: string
  status?: number
  latencyMs?: number
  model?: string
}

export interface InitData {
  workspaces: Workspace[]
  sessions: SessionState[]
  claudePath: string | null
  appVersion: string
  lastActiveSessionId?: string
  usage: UsageEntry[]
}

export interface PersistedIndex {
  workspaces: Workspace[]
  sessions: SessionMeta[]
  lastActiveSessionId?: string
  /** 上一次在任意会话中选择的模型，新对话默认沿用 */
  lastModel?: string
  /** 最近添加过的项目目录 */
  recentWorkspaces?: RecentWorkspace[]
  /** 会话排序迁移版本（v1：按 updatedAt 初始化 order） */
  sessionOrderVersion?: number
}

export interface SessionPatch {
  sessionId: string
  state: SessionState
}

export interface MessagesUpdate {
  sessionId: string
  messages: ChatMessage[]
  /** true 时用 messages 整体替换该会话的消息列表（编辑重发截断历史时使用） */
  replace?: boolean
}

export interface PermissionDecision {
  requestId: string
  decision: 'allow' | 'allow_session' | 'deny'
  message?: string
}

export interface QuestionOption {
  label: string
  description: string
  preview?: string
}

export interface QuestionItem {
  question: string
  header: string
  options: QuestionOption[]
  multiSelect?: boolean
}

/** AskUserQuestion 工具发给渲染层的问卷请求 */
export interface QuestionRequest {
  requestId: string
  sessionId: string
  questions: QuestionItem[]
  createdAt: number
}

export interface QuestionAnswer {
  requestId: string
  /** 问题文本 -> 回答（多选以 ", " 连接）；未作答的题省略 */
  answers: Record<string, string>
  /** 用户直接跳过整组问题 */
  skipped?: boolean
}

/** 输入框 / 菜单里可选的技能或斜杠命令 */
export interface SlashCommandInfo {
  name: string
  description: string
  argumentHint: string
  aliases?: string[]
  builtin?: boolean
  /** 来源（user / project / plugin 等），内置命令为空 */
  source?: string
}

/** 工作区文件预览内容 */
export interface FilePreview {
  /** 相对工作区根目录的路径（使用 / 分隔） */
  path: string
  kind: 'text' | 'image' | 'binary'
  /** 文本内容（kind=text 时存在） */
  content?: string
  /** 图片 data URL（kind=image 时存在） */
  dataUrl?: string
  /** 推测的 highlight.js 语言 */
  language?: string
  /** 是否 Markdown 文件 */
  markdown?: boolean
  /** 文件字节大小 */
  size: number
  /** 文本是否因过大而截断 */
  truncated?: boolean
  mtimeMs?: number
}

export interface SendMessagePayload {
  sessionId: string
  text: string
  images?: ImageAttachment[]
}

/** 编辑已发送的用户消息并重新发送 */
export interface EditMessagePayload {
  sessionId: string
  messageId: string
  text: string
  images?: ImageAttachment[]
  files?: FileAttachment[]
}

/** 语音识别流式事件 */
export type SpeechEvent =
  | { type: 'ready'; token: string }
  | { type: 'partial'; token: string; text: string }
  | { type: 'final'; token: string; text: string }
  | { type: 'error'; token: string; error: string }
  | { type: 'closed'; token: string }

/** 开始语音识别结果 */
export interface SpeechStartResult {
  ok: boolean
  token?: string
  error?: string
}

/** 内置终端输出块的类型 */
export type TerminalChunkKind = 'command' | 'stdout' | 'stderr' | 'stdin' | 'system'

export interface TerminalChunk {
  id: number
  kind: TerminalChunkKind
  text: string
}

/** 一个终端标签页的状态快照 */
export interface TerminalState {
  id: string
  workspaceId: string
  cwd: string
  running: boolean
  /** 最近一次执行（或正在执行）的命令 */
  command?: string
  exitCode?: number | null
  chunks: TerminalChunk[]
}

/** 终端状态变化推送 */
export interface TerminalPatch {
  terminalId: string
  running: boolean
  cwd: string
  command?: string
  exitCode?: number | null
}

export interface TerminalChunkEvent {
  terminalId: string
  chunk: TerminalChunk
}

export interface TerminalClearEvent {
  terminalId: string
}

/** 终端输入框 Tab 补全结果 */
export interface TerminalCompletionResult {
  /** 需要被替换的输入区间 [start, end) */
  start: number
  end: number
  /** 候选补全文本（已包含路径前缀 / 目录尾斜杠） */
  candidates: string[]
}

/** package.json 中可直接运行的脚本 */
export interface TerminalScript {
  name: string
  command: string
  packageManager: string
}

/** Windows 渲染进程推送到主进程的录音数据（16kHz 单声道 16-bit PCM） */
export interface SpeechAudioPayload {
  token: string
  pcm: Uint8Array
}
