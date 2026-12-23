import type {
  InitData,
  ModelOption,
  MessagesUpdate,
  PermissionDecision,
  PermissionRequest,
  QuestionAnswer,
  QuestionRequest,
  RecentWorkspace,
  SessionPatch,
  SessionState,
  SlashCommandInfo,
  TerminalChunkEvent,
  TerminalClearEvent,
  TerminalCompletionResult,
  TerminalPatch,
  TerminalScript,
  TerminalState,
  Workspace
} from './types'

export interface SessionDetail {
  state: SessionState
  messages: import('./types').ChatMessage[]
}

export interface ElectronApi {
  /** 当前运行平台（process.platform） */
  platform: string
  init(): Promise<InitData>
  addWorkspace(path?: string): Promise<Workspace | null>
  listRecentWorkspaces(): Promise<RecentWorkspace[]>
  removeRecentWorkspace(path: string): Promise<void>
  reorderWorkspaces(orderedIds: string[]): Promise<void>
  reorderSessions(workspaceId: string, orderedIds: string[]): Promise<void>
  removeWorkspace(id: string): Promise<{ sessionIds: string[] }>
  setWorkspaceArchived(id: string, archived: boolean): Promise<void>
  createSession(workspaceId: string): Promise<SessionState>
  deleteSession(id: string): Promise<void>
  setSessionTitle(id: string, title: string): Promise<void>
  setSessionArchived(id: string, archived: boolean): Promise<void>
  getSession(id: string): Promise<SessionDetail>
  send(
    sessionId: string,
    text: string,
    images?: import('./types').ImageAttachment[],
    files?: import('./types').FileAttachment[]
  ): Promise<void>
  /** 编辑已发送的用户消息并重新发送：会截断该消息及之后的对话再重新请求 */
  editAndResend(
    sessionId: string,
    messageId: string,
    text: string,
    images?: import('./types').ImageAttachment[],
    files?: import('./types').FileAttachment[]
  ): Promise<void>
  stop(sessionId: string): Promise<void>
  setModel(sessionId: string, model: string): Promise<void>
  setPermissionMode(sessionId: string, mode: import('./types').PermissionMode): Promise<void>
  setActiveSession(sessionId: string | null): Promise<void>
  respondPermission(decision: PermissionDecision): Promise<void>
  respondQuestion(response: QuestionAnswer): Promise<void>
  openExternal(url: string): Promise<void>
  revealPath(target: string): Promise<void>
  openPath(target: string): Promise<void>
  copyText(text: string): Promise<void>
  /** 获取剪贴板 / 拖拽得到的本地文件路径，纯数据文件（无本地路径）返回空字符串 */
  getPathForFile(file: File): string
  /** 保存剪贴板里没有本地路径的文件内容，返回应用数据目录中的文件路径 */
  importPastedFile(
    name: string,
    data: Uint8Array
  ): Promise<{ name: string; path: string; size: number }>
  getGitStatus(workspaceId: string): Promise<import('./types').GitStatus>
  /** 源代码管理：获取暂存 / 未暂存的改动文件列表 */
  getGitChanges(workspaceId: string): Promise<import('./types').GitChanges>
  /** 源代码管理：查看某个文件的 diff */
  getGitDiff(
    workspaceId: string,
    payload: {
      path: string
      staged: boolean
      status: import('./types').GitChangeStatus
      origPath?: string
    }
  ): Promise<import('./types').GitFileDiff>
  /** 源代码管理：暂存指定文件 */
  stageGitPaths(workspaceId: string, paths: string[]): Promise<void>
  /** 源代码管理：取消暂存指定文件 */
  unstageGitPaths(workspaceId: string, paths: string[]): Promise<void>
  /** 源代码管理：放弃指定文件的未暂存改动（未跟踪文件会被删除） */
  discardGitPaths(workspaceId: string, paths: string[]): Promise<void>
  /** 切换分支（支持远程分支，会自动创建对应的本地跟踪分支），返回实际切到的本地分支名 */
  checkoutBranch(workspaceId: string, branch: string): Promise<string>
  commitChanges(workspaceId: string, push: boolean): Promise<import('./types').GitCommitResult>
  /** Git 时间线：拉取远程更新到本地（current：当前分支，all：全部分支） */
  pullGitRemote(
    workspaceId: string,
    scope: import('./types').GitPullScope
  ): Promise<import('./types').GitPullResult>
  /** Git 时间线：分页获取提交历史 */
  getGitLog(
    workspaceId: string,
    options?: import('./types').GitLogOptions
  ): Promise<import('./types').GitLog>
  /** Git 时间线：获取某次提交改动的文件列表 */
  getGitCommitFiles(workspaceId: string, hash: string): Promise<import('./types').GitCommitFiles>
  /** Git 时间线：获取某次提交的改动统计（文件数 / 新增行 / 删除行） */
  getGitCommitStats(workspaceId: string, hash: string): Promise<import('./types').GitCommitStats>
  /** Git 时间线：查看某次提交里某个文件的 diff */
  getGitCommitDiff(
    workspaceId: string,
    payload: {
      hash: string
      path: string
      status: import('./types').GitChangeStatus
      origPath?: string
    }
  ): Promise<import('./types').GitFileDiff>
  setTheme(source: import('./types').ThemeSource): Promise<void>
  notify(payload: { sessionId: string; title: string; body: string }): Promise<void>
  listSkills(workspaceId: string): Promise<SlashCommandInfo[]>
  listModels(): Promise<ModelOption[]>
  listProviders(): Promise<import('./types').ClaudeProviderState>
  createProvider(input: import('./types').ClaudeProviderInput): Promise<import('./types').ClaudeProviderState>
  updateProvider(
    id: string,
    input: import('./types').ClaudeProviderInput
  ): Promise<import('./types').ClaudeProviderState>
  deleteProvider(id: string): Promise<import('./types').ClaudeProviderState>
  switchProvider(id: string): Promise<import('./types').ClaudeProviderState>
  clearProviderSelection(): Promise<import('./types').ClaudeProviderState>
  testProvider(input: import('./types').ClaudeProviderInput): Promise<import('./types').ProviderTestResult>
  listFiles(workspaceId: string): Promise<string[]>
  readFile(workspaceId: string, filePath: string): Promise<import('./types').FilePreview>
  /** 内置终端 */
  listTerminals(workspaceId: string): Promise<TerminalState[]>
  createTerminal(workspaceId: string): Promise<TerminalState>
  runTerminalCommand(terminalId: string, command: string): Promise<void>
  completeTerminalInput(
    terminalId: string,
    input: string,
    cursor: number
  ): Promise<TerminalCompletionResult>
  sendTerminalInput(terminalId: string, data: string): Promise<void>
  resizeTerminal(terminalId: string, cols: number, rows: number): Promise<void>
  stopTerminal(terminalId: string): Promise<void>
  closeTerminal(terminalId: string): Promise<void>
  clearTerminal(terminalId: string): Promise<void>
  listTerminalScripts(workspaceId: string): Promise<TerminalScript[]>
  onTerminalChunk(cb: (event: TerminalChunkEvent) => void): () => void
  onTerminalState(cb: (patch: TerminalPatch) => void): () => void
  onTerminalCleared(cb: (event: TerminalClearEvent) => void): () => void
  startSpeech(): Promise<import('./types').SpeechStartResult>
  stopSpeech(): Promise<void>
  /** 仅 Windows 使用：推送一段 16k 单声道 PCM16 录音数据 */
  sendSpeechAudio(token: string, pcm: Uint8Array): void
  /** 仅 Windows 使用：录音结束 */
  endSpeechAudio(token: string): void
  onSpeechEvent(cb: (event: import('./types').SpeechEvent) => void): () => void
  onSessionState(cb: (patch: SessionPatch) => void): () => void
  onSessionMessages(cb: (update: MessagesUpdate) => void): () => void
  onSessionDeleted(cb: (payload: { sessionId: string }) => void): () => void
  onWorkspaceRemoved(cb: (payload: { workspaceId: string; sessionIds: string[] }) => void): () => void
  onPermissionRequest(cb: (request: PermissionRequest) => void): () => void
  onPermissionResolved(cb: (payload: { requestId: string }) => void): () => void
  onQuestionRequest(cb: (request: QuestionRequest) => void): () => void
  onQuestionResolved(cb: (payload: { requestId: string }) => void): () => void
  onUsageEntry(cb: (entry: import('./types').UsageEntry) => void): () => void
  onNotifyClick(cb: (payload: { sessionId: string }) => void): () => void
}
