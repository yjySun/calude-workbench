import { computed, reactive } from 'vue'
import type {
  ChatMessage,
  ClaudeProvider,
  ClaudeProviderInput,
  ClaudeProviderState,
  FileAttachment,
  FilePreview,
  GitChange,
  GitChanges,
  GitLog,
  GitLogScope,
  GitPullScope,
  GitStatus,
  ImageAttachment,
  ModelOption,
  PermissionDecision,
  ProviderTestResult,
  PermissionMode,
  PermissionRequest,
  QuestionAnswer,
  QuestionRequest,
  RecentWorkspace,
  SessionState,
  SlashCommandInfo,
  TerminalChunk,
  TerminalPatch,
  TerminalScript,
  TerminalState,
  ThemeSource,
  TextBlock,
  UsageEntry,
  Workspace
} from '@shared/types'

export interface TerminalTabView {
  id: string
  workspaceId: string
  cwd: string
  running: boolean
  command?: string
  exitCode?: number | null
  chunks: TerminalChunk[]
}

export interface FilePreviewView {
  workspaceId: string
  /** 请求的路径（预览加载成功后为相对工作区的路径） */
  path: string
  data: FilePreview | null
  loading: boolean
  error: string | null
}

export interface EditingMessageState {
  sessionId: string
  messageId: string
  /** 进入编辑前输入框里的草稿，取消编辑时恢复 */
  previousDraft: string
}

interface AppState {
  ready: boolean
  claudePath: string | null
  appVersion: string
  workspaces: Workspace[]
  sessions: Record<string, SessionState>
  activeSessionId: string | null
  messages: Record<string, ChatMessage[]>
  loaded: Record<string, boolean>
  permissions: PermissionRequest[]
  questions: QuestionRequest[]
  drafts: Record<string, string>
  /** 正在编辑并准备重新发送的消息 */
  editingMessage: EditingMessageState | null
  collapsed: Record<string, boolean>
  expandedWorkspaces: Record<string, boolean>
  archivedOpen: boolean
  searchQuery: string
  theme: ThemeSource
  resolvedTheme: 'light' | 'dark'
  toast: string | null
  notifyEnabled: boolean
  usage: UsageEntry[]
  skills: Record<string, SlashCommandInfo[]>
  skillsLoading: Record<string, boolean>
  models: ModelOption[]
  modelsLoading: boolean
  /** 执行完成但用户尚未查看的会话 */
  unread: Record<string, boolean>
  files: Record<string, string[]>
  filesLoading: Record<string, boolean>
  git: Record<string, GitStatus>
  gitLoading: Record<string, boolean>
  /** 源代码管理面板：暂存 / 未暂存改动列表 */
  gitChanges: Record<string, GitChanges>
  gitChangesLoading: Record<string, boolean>
  sourceControlOpen: boolean
  /** Git 时间线面板 */
  gitTimelineOpen: boolean
  gitLog: Record<string, GitLog>
  gitLogLoading: Record<string, boolean>
  gitLogMoreLoading: Record<string, boolean>
  /** 侧边栏文件预览面板 */
  filePreview: FilePreviewView | null
  /** 内置终端面板 */
  terminalOpen: boolean
  terminalMaximized: boolean
  terminalHeight: number
  terminals: Record<string, TerminalTabView>
  /** 工作区 -> 终端标签页顺序 */
  workspaceTerminals: Record<string, string[]>
  activeTerminalByWorkspace: Record<string, string | null>
  terminalScripts: Record<string, TerminalScript[]>
  /** Claude 中转站配置 */
  providers: ClaudeProvider[]
  currentProviderId: string | null
  providersSettingsPath: string
  providerDialogOpen: boolean
}

export const state = reactive<AppState>({
  ready: false,
  claudePath: null,
  appVersion: '',
  workspaces: [],
  sessions: {},
  activeSessionId: null,
  messages: {},
  loaded: {},
  permissions: [],
  questions: [],
  drafts: {},
  editingMessage: null,
  collapsed: {},
  expandedWorkspaces: {},
  archivedOpen: false,
  searchQuery: '',
  theme: 'system',
  resolvedTheme: 'light',
  toast: null,
  notifyEnabled: true,
  usage: [],
  skills: {},
  skillsLoading: {},
  models: [],
  modelsLoading: false,
  unread: {},
  files: {},
  filesLoading: {},
  git: {},
  gitLoading: {},
  gitChanges: {},
  gitChangesLoading: {},
  sourceControlOpen: false,
  gitTimelineOpen: false,
  gitLog: {},
  gitLogLoading: {},
  gitLogMoreLoading: {},
  filePreview: null,
  terminalOpen: false,
  terminalMaximized: false,
  terminalHeight: 320,
  terminals: {},
  workspaceTerminals: {},
  activeTerminalByWorkspace: {},
  terminalScripts: {},
  providers: [],
  currentProviderId: null,
  providersSettingsPath: '',
  providerDialogOpen: false
})

let toastTimer: ReturnType<typeof setTimeout> | null = null
let listenersRegistered = false

const THEME_KEY = 'cw-theme'
const NOTIFY_KEY = 'cw-notify-enabled'
const TERMINAL_OPEN_KEY = 'cw-terminal-open'
const TERMINAL_HEIGHT_KEY = 'cw-terminal-height'
const MAX_TERMINAL_RENDER_CHARS = 1_000_000

/** 每个终端当前本地缓存的字符数（用于修剪输出，不需要响应式） */
const terminalCharCounts = new Map<string, number>()
const terminalEnsuring = new Map<string, Promise<void>>()

function loadTerminalPreferences(): void {
  try {
    if (localStorage.getItem(TERMINAL_OPEN_KEY) === '1') state.terminalOpen = true
    const height = Number(localStorage.getItem(TERMINAL_HEIGHT_KEY))
    if (Number.isFinite(height) && height >= 140 && height <= 900) state.terminalHeight = height
  } catch {
    // localStorage 不可用时使用默认值
  }
}

function persistTerminalOpen(): void {
  try {
    localStorage.setItem(TERMINAL_OPEN_KEY, state.terminalOpen ? '1' : '0')
  } catch {
    // 忽略持久化失败
  }
}

export function setNotifyEnabled(enabled: boolean): void {
  state.notifyEnabled = enabled
  try {
    localStorage.setItem(NOTIFY_KEY, enabled ? '1' : '0')
  } catch {
    // 忽略持久化失败
  }
  showToast(enabled ? '桌面通知已开启：任务完成或等待你处理时提醒' : '桌面通知已关闭')
}

function loadNotifyPreference(): void {
  try {
    const saved = localStorage.getItem(NOTIFY_KEY)
    if (saved === '0') state.notifyEnabled = false
    else if (saved === '1') state.notifyEnabled = true
  } catch {
    // localStorage 不可用时使用默认值
  }
}

/** 应用刚启动时点击通知，会话列表还未加载，先记下来等初始化完成再跳转 */
let pendingNotifySessionId: string | null = null

function notificationPreview(sessionId: string): string {
  const list = state.messages[sessionId] ?? []
  for (let i = list.length - 1; i >= 0; i--) {
    const msg = list[i]
    if (msg.role !== 'assistant') continue
    const text = msg.blocks
      .filter((b): b is TextBlock => b.type === 'text')
      .map((b) => b.text)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (text) return text.length > 120 ? `${text.slice(0, 120)}…` : text
  }
  return ''
}

/** 用户当前是否正在查看该会话（会话处于激活状态且应用窗口处于聚焦状态） */
function isViewingSession(sessionId: string): boolean {
  return state.activeSessionId === sessionId && document.hasFocus()
}

function notificationExcerpt(text: string, max = 120): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max)}…` : clean
}

/** 任务因等待用户回答/确认而停住时，若用户不在该对话页面则发桌面通知 */
function notifyInputNeeded(
  sessionId: string,
  kind: 'question' | 'permission',
  detail: string
): void {
  if (!state.notifyEnabled) return
  const title = sessionTitle(sessionId)
  const heading = kind === 'question' ? `等待回答 · ${title}` : `等待确认 · ${title}`
  const body = notificationExcerpt(detail) || '点击查看并处理'
  void window.api.notify({ sessionId, title: heading, body }).catch(() => {})
}

function notifyQuestionNeeded(request: QuestionRequest): void {
  const first = request.questions[0]?.question ?? ''
  const extra = request.questions.length > 1 ? `（共 ${request.questions.length} 个问题）` : ''
  notifyInputNeeded(request.sessionId, 'question', first ? `${first}${extra}` : '')
}

function notifyPermissionNeeded(request: PermissionRequest): void {
  const detail = request.title?.trim() || `Claude 请求使用工具「${request.toolName}」`
  notifyInputNeeded(request.sessionId, 'permission', detail)
}

function notifyTurnFinished(sessionId: string): void {
  if (!state.notifyEnabled) return
  const session = state.sessions[sessionId]
  if (!session) return
  const title = session.title || '对话'
  const error = session.error?.trim()
  const preview = notificationPreview(sessionId)
  let heading: string
  let body: string
  if (error) {
    heading = `任务出错 · ${title}`
    body = error.length > 120 ? `${error.slice(0, 120)}…` : error
  } else {
    heading = `任务完成 · ${title}`
    body = preview || '点击查看结果'
  }
  void window.api.notify({ sessionId, title: heading, body }).catch(() => {})
}

function resolveTheme(source: ThemeSource): 'light' | 'dark' {
  if (source === 'system') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  }
  return source
}

function applyTheme(): void {
  state.resolvedTheme = resolveTheme(state.theme)
  document.documentElement.dataset.theme = state.resolvedTheme
  document.documentElement.style.colorScheme = state.resolvedTheme
}

/** 在挂载应用前同步执行，避免首帧主题闪烁 */
export function initTheme(): void {
  try {
    const saved = localStorage.getItem(THEME_KEY)
    if (saved === 'light' || saved === 'dark' || saved === 'system') state.theme = saved
  } catch {
    // localStorage 不可用时使用默认值
  }
  applyTheme()
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (state.theme === 'system') {
      applyTheme()
      void window.api.setTheme('system').catch(() => {})
    }
  })
  void window.api.setTheme(state.theme).catch(() => {})
}

export function setTheme(source: ThemeSource): void {
  state.theme = source
  try {
    localStorage.setItem(THEME_KEY, source)
  } catch {
    // 忽略持久化失败
  }
  applyTheme()
  void window.api.setTheme(source).catch(() => {})
}

export async function openFolder(target: string | undefined): Promise<void> {
  if (!target) return
  try {
    await window.api.openPath(target)
  } catch (err) {
    showToast(cleanErrorMessage(err))
  }
}

export function showToast(message: string): void {
  state.toast = message
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    state.toast = null
  }, 3600)
}

function cleanErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '')
}

function upsertMessages(sessionId: string, changed: ChatMessage[]): void {
  let list = state.messages[sessionId]
  if (!list) {
    list = []
    state.messages[sessionId] = list
  }
  for (const msg of changed) {
    const idx = list.findIndex((m) => m.id === msg.id)
    if (idx >= 0) list[idx] = msg
    else list.push(msg)
  }
}

function removeSessionLocal(sessionId: string): void {
  delete state.sessions[sessionId]
  delete state.messages[sessionId]
  delete state.loaded[sessionId]
  delete state.drafts[sessionId]
  delete state.unread[sessionId]
  if (state.editingMessage?.sessionId === sessionId) state.editingMessage = null
  if (state.activeSessionId === sessionId) {
    const next = mostRecentSession()
    state.activeSessionId = next?.id ?? null
    void window.api.setActiveSession(state.activeSessionId)
    if (state.activeSessionId) void loadSession(state.activeSessionId)
  }
}

function isWorkspaceArchived(workspaceId: string): boolean {
  return state.workspaces.find((w) => w.id === workspaceId)?.archived === true
}

function mostRecentSession(): SessionState | null {
  // 已归档项目里的会话不再参与自动切换
  const candidates = Object.values(state.sessions).filter(
    (s) => !isWorkspaceArchived(s.workspaceId)
  )
  const active = candidates.filter((s) => !s.archived)
  const all = (active.length > 0 ? active : candidates).sort(
    (a, b) => b.updatedAt - a.updatedAt
  )
  return all[0] ?? null
}

function registerEvents(): void {
  if (listenersRegistered) return
  listenersRegistered = true

  window.api.onSessionState((patch) => {
    const prev = state.sessions[patch.sessionId]
    const wasRunning = prev?.running ?? false
    state.sessions[patch.sessionId] = patch.state
    if (patch.state.running) {
      delete state.unread[patch.sessionId]
    } else if (wasRunning) {
      const wsId = patch.state.workspaceId
      if (wsId) {
        void loadGitStatus(wsId, true)
        if (state.gitChanges[wsId] || state.sourceControlOpen) void loadGitChanges(wsId, true)
        refreshGitLogIfVisible(wsId)
      }
      if (isViewingSession(patch.sessionId)) {
        delete state.unread[patch.sessionId]
      } else {
        state.unread[patch.sessionId] = true
        notifyTurnFinished(patch.sessionId)
      }
    }
  })

  window.api.onSessionMessages((update) => {
    if (update.replace) {
      state.messages[update.sessionId] = update.messages
    } else {
      upsertMessages(update.sessionId, update.messages)
    }
    if (isViewingSession(update.sessionId)) {
      delete state.unread[update.sessionId]
    }
  })

  window.api.onSessionDeleted(({ sessionId }) => {
    removeSessionLocal(sessionId)
  })

  window.api.onWorkspaceRemoved(({ workspaceId, sessionIds }) => {
    if (state.filePreview?.workspaceId === workspaceId) closeFilePreview()
    state.workspaces = state.workspaces.filter((w) => w.id !== workspaceId)
    delete state.collapsed[workspaceId]
    delete state.git[workspaceId]
    delete state.gitLoading[workspaceId]
    delete state.gitChanges[workspaceId]
    delete state.gitChangesLoading[workspaceId]
    delete state.gitLog[workspaceId]
    delete state.gitLogLoading[workspaceId]
    delete state.gitLogMoreLoading[workspaceId]
    gitLogPending.delete(workspaceId)
    gitLogSeq.delete(workspaceId)
    for (const id of sessionIds) {
      delete state.sessions[id]
      delete state.messages[id]
      delete state.loaded[id]
      delete state.drafts[id]
      delete state.unread[id]
    }
    for (const terminalId of state.workspaceTerminals[workspaceId] ?? []) {
      delete state.terminals[terminalId]
      terminalCharCounts.delete(terminalId)
    }
    delete state.workspaceTerminals[workspaceId]
    delete state.activeTerminalByWorkspace[workspaceId]
    delete state.terminalScripts[workspaceId]
    if (state.activeSessionId && sessionIds.includes(state.activeSessionId)) {
      const next = mostRecentSession()
      state.activeSessionId = next?.id ?? null
      void window.api.setActiveSession(state.activeSessionId)
      if (state.activeSessionId) void loadSession(state.activeSessionId)
    }
  })

  window.api.onPermissionRequest((request) => {
    if (state.permissions.some((p) => p.requestId === request.requestId)) return
    const awaitingInSession = state.permissions.some((p) => p.sessionId === request.sessionId)
    state.permissions.push(request)
    if (!awaitingInSession && !isViewingSession(request.sessionId)) {
      notifyPermissionNeeded(request)
    }
  })

  window.api.onPermissionResolved(({ requestId }) => {
    state.permissions = state.permissions.filter((p) => p.requestId !== requestId)
  })

  window.api.onQuestionRequest((request) => {
    if (state.questions.some((q) => q.requestId === request.requestId)) return
    const awaitingInSession = state.questions.some((q) => q.sessionId === request.sessionId)
    state.questions.push(request)
    if (!awaitingInSession && !isViewingSession(request.sessionId)) {
      notifyQuestionNeeded(request)
    }
  })

  window.api.onQuestionResolved(({ requestId }) => {
    state.questions = state.questions.filter((q) => q.requestId !== requestId)
  })

  window.api.onUsageEntry((entry) => {
    state.usage.push(entry)
  })

  window.api.onNotifyClick(({ sessionId }) => {
    if (state.sessions[sessionId]) void selectSession(sessionId)
    else pendingNotifySessionId = sessionId
  })

  window.api.onTerminalChunk(({ terminalId, chunk }) => {
    const tab = state.terminals[terminalId]
    if (!tab) return
    tab.chunks.push(chunk)
    terminalCharCounts.set(
      terminalId,
      (terminalCharCounts.get(terminalId) ?? 0) + chunk.text.length
    )
    trimTerminalChunks(tab)
  })

  window.api.onTerminalState((patch) => {
    const tab = state.terminals[patch.terminalId]
    if (tab) applyTerminalPatch(tab, patch)
  })

  window.api.onTerminalCleared(({ terminalId }) => {
    const tab = state.terminals[terminalId]
    if (!tab) return
    tab.chunks = []
    terminalCharCounts.set(terminalId, 0)
  })
}

export async function initApp(): Promise<void> {
  if (state.ready) return
  loadNotifyPreference()
  loadTerminalPreferences()
  registerEvents()
  const data = await window.api.init()
  state.claudePath = data.claudePath
  state.appVersion = data.appVersion
  state.workspaces = data.workspaces
  state.usage = data.usage ?? []
  for (const session of data.sessions) {
    state.sessions[session.id] = session
  }
  state.ready = true
  void loadModels()
  void loadProviders()
  for (const ws of state.workspaces) void loadGitStatus(ws.id)
  const notifiedSession = pendingNotifySessionId && state.sessions[pendingNotifySessionId]
    ? pendingNotifySessionId
    : null
  pendingNotifySessionId = null
  const preferred = notifiedSession
    ?? (data.lastActiveSessionId
      && state.sessions[data.lastActiveSessionId]
      && !isWorkspaceArchived(state.sessions[data.lastActiveSessionId].workspaceId)
      ? data.lastActiveSessionId
      : mostRecentSession()?.id ?? null)
  if (preferred) {
    state.activeSessionId = preferred
    await loadSession(preferred)
  }
}

export async function loadSession(sessionId: string): Promise<void> {
  if (state.loaded[sessionId]) return
  try {
    const detail = await window.api.getSession(sessionId)
    if (!state.loaded[sessionId]) {
      const pending = state.messages[sessionId] ?? []
      const merged = new Map(detail.messages.map((m) => [m.id, m]))
      for (const m of pending) merged.set(m.id, m)
      state.messages[sessionId] = [...merged.values()]
      state.sessions[sessionId] = detail.state
      state.loaded[sessionId] = true
    }
  } catch (err) {
    showToast(cleanErrorMessage(err))
  }
}

export async function selectSession(sessionId: string): Promise<void> {
  if (!state.sessions[sessionId]) return
  if (state.activeSessionId === sessionId) {
    delete state.unread[sessionId]
    return
  }
  if (state.editingMessage && state.editingMessage.sessionId !== sessionId) {
    cancelEditMessage()
  }
  state.activeSessionId = sessionId
  delete state.unread[sessionId]
  void window.api.setActiveSession(sessionId)
  await loadSession(sessionId)
}

export async function createSession(workspaceId: string): Promise<SessionState> {
  const session = await window.api.createSession(workspaceId)
  state.sessions[session.id] = session
  state.messages[session.id] = []
  state.loaded[session.id] = true
  delete state.unread[session.id]
  state.activeSessionId = session.id
  void window.api.setActiveSession(session.id)
  return session
}

export async function deleteSession(sessionId: string): Promise<void> {
  try {
    await window.api.deleteSession(sessionId)
  } catch (err) {
    showToast(cleanErrorMessage(err))
  }
}

export async function deleteSessions(sessionIds: string[]): Promise<void> {
  for (const sessionId of sessionIds) {
    await deleteSession(sessionId)
  }
}

export async function renameSession(sessionId: string, title: string): Promise<void> {
  const session = state.sessions[sessionId]
  const next = title.trim()
  if (!session || !next || next === session.title) return
  const prev = session.title
  session.title = next
  try {
    await window.api.setSessionTitle(sessionId, next)
  } catch (err) {
    session.title = prev
    showToast(cleanErrorMessage(err))
  }
}

export async function setSessionArchived(sessionId: string, archived: boolean): Promise<void> {
  const session = state.sessions[sessionId]
  if (!session) return
  const prev = session.archived
  session.archived = archived || undefined
  try {
    await window.api.setSessionArchived(sessionId, archived)
    if (archived && state.activeSessionId === sessionId) {
      const next = mostRecentSession()
      state.activeSessionId = next?.id ?? null
      void window.api.setActiveSession(state.activeSessionId)
      if (state.activeSessionId) await loadSession(state.activeSessionId)
    }
  } catch (err) {
    session.archived = prev
    showToast(cleanErrorMessage(err))
  }
}

export async function setSessionsArchived(sessionIds: string[], archived: boolean): Promise<void> {
  for (const sessionId of sessionIds) {
    await setSessionArchived(sessionId, archived)
  }
}

export async function addWorkspace(path?: string): Promise<Workspace | null> {
  try {
    const workspace = await window.api.addWorkspace(path)
    if (workspace) {
      const existing = state.workspaces.find((w) => w.id === workspace.id)
      if (existing) {
        // 重新添加已归档的项目时，主进程会取消归档，这里同步本地状态
        existing.archived = undefined
      } else {
        state.workspaces.unshift(workspace)
      }
      state.collapsed[workspace.id] = false
      void loadGitStatus(workspace.id)
    }
    return workspace
  } catch (err) {
    showToast(cleanErrorMessage(err))
    return null
  }
}

export async function setWorkspaceArchived(
  workspaceId: string,
  archived: boolean
): Promise<void> {
  const workspace = state.workspaces.find((w) => w.id === workspaceId)
  if (!workspace) return
  const prev = workspace.archived
  workspace.archived = archived || undefined
  try {
    await window.api.setWorkspaceArchived(workspaceId, archived)
    const active = state.activeSessionId ? state.sessions[state.activeSessionId] : undefined
    if (archived && active?.workspaceId === workspaceId) {
      const next = mostRecentSession()
      state.activeSessionId = next?.id ?? null
      void window.api.setActiveSession(state.activeSessionId)
      if (state.activeSessionId) await loadSession(state.activeSessionId)
    }
  } catch (err) {
    workspace.archived = prev
    showToast(cleanErrorMessage(err))
  }
}

export async function listRecentWorkspaces(): Promise<RecentWorkspace[]> {
  try {
    const list = await window.api.listRecentWorkspaces()
    return Array.isArray(list) ? list : []
  } catch (err) {
    console.warn('[workspace] 加载最近项目失败', err)
    return []
  }
}

export async function removeRecentWorkspace(path: string): Promise<void> {
  try {
    await window.api.removeRecentWorkspace(path)
  } catch (err) {
    showToast(cleanErrorMessage(err))
  }
}

export async function reorderWorkspaces(orderedIds: string[]): Promise<void> {
  const byId = new Map(state.workspaces.map((w) => [w.id, w]))
  const next: Workspace[] = []
  for (const id of orderedIds) {
    const ws = byId.get(id)
    if (ws) {
      next.push(ws)
      byId.delete(id)
    }
  }
  for (const ws of byId.values()) next.push(ws)
  state.workspaces = next
  try {
    await window.api.reorderWorkspaces(orderedIds)
  } catch (err) {
    showToast(cleanErrorMessage(err))
  }
}

export async function reorderSessions(workspaceId: string, orderedIds: string[]): Promise<void> {
  orderedIds.forEach((id, idx) => {
    const session = state.sessions[id]
    if (session && session.workspaceId === workspaceId) session.order = idx
  })
  try {
    await window.api.reorderSessions(workspaceId, orderedIds)
  } catch (err) {
    showToast(cleanErrorMessage(err))
  }
}

export async function removeWorkspace(workspaceId: string): Promise<void> {
  try {
    await window.api.removeWorkspace(workspaceId)
  } catch (err) {
    showToast(cleanErrorMessage(err))
  }
}

export async function sendMessage(
  text: string,
  images: ImageAttachment[] = [],
  files: FileAttachment[] = []
): Promise<boolean> {
  const id = state.activeSessionId
  if (!id) return false
  const trimmed = text.trim()
  if (!trimmed && images.length === 0 && files.length === 0) return false
  // Vue 响应式代理无法通过 IPC 结构化克隆，发送前转成普通对象
  const plainImages = images.map((img) => ({
    id: img.id,
    mediaType: img.mediaType,
    dataUrl: img.dataUrl,
    name: img.name
  }))
  const plainFiles = files.map((file) => ({
    id: file.id,
    name: file.name,
    path: file.path,
    size: file.size
  }))
  if (state.sessions[id]) state.sessions[id].error = undefined
  try {
    await window.api.send(id, trimmed, plainImages, plainFiles)
    return true
  } catch (err) {
    const message = cleanErrorMessage(err)
    if (state.sessions[id]) state.sessions[id].error = message
    showToast(`发送失败：${message}`)
    return false
  }
}

function userMessageText(msg: ChatMessage): string {
  return msg.blocks
    .filter((b): b is TextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
}

/** 进入编辑模式：把已发送的用户消息（含图片 / 文件附件）填回输入框 */
export function beginEditMessage(sessionId: string, messageId: string): void {
  const list = state.messages[sessionId]
  const msg = list?.find((m) => m.id === messageId)
  if (!msg || msg.role !== 'user') return
  if (state.sessions[sessionId]?.running) {
    showToast('当前对话执行中，完成后可编辑')
    return
  }
  state.editingMessage = {
    sessionId,
    messageId,
    previousDraft: state.drafts[sessionId] ?? ''
  }
  state.drafts[sessionId] = userMessageText(msg)
}

/** 退出编辑模式，默认恢复进入编辑前的草稿 */
export function cancelEditMessage(restoreDraft = true): void {
  const edit = state.editingMessage
  if (!edit) return
  if (restoreDraft) state.drafts[edit.sessionId] = edit.previousDraft
  state.editingMessage = null
}

/** 编辑已发送的用户消息并重新发送（截断该消息及之后的对话） */
export async function editAndResendMessage(
  messageId: string,
  text: string,
  images: ImageAttachment[] = [],
  files: FileAttachment[] = []
): Promise<boolean> {
  const id = state.activeSessionId
  if (!id) return false
  const trimmed = text.trim()
  if (!trimmed && images.length === 0 && files.length === 0) return false
  const list = state.messages[id] ?? []
  if (!list.some((m) => m.id === messageId && m.role === 'user')) {
    showToast('要编辑的消息不存在')
    return false
  }
  const plainImages = images.map((img) => ({
    id: img.id,
    mediaType: img.mediaType,
    dataUrl: img.dataUrl,
    name: img.name
  }))
  const plainFiles = files.map((file) => ({
    id: file.id,
    name: file.name,
    path: file.path,
    size: file.size
  }))
  if (state.sessions[id]) state.sessions[id].error = undefined
  try {
    await window.api.editAndResend(id, messageId, trimmed, plainImages, plainFiles)
    return true
  } catch (err) {
    const message = cleanErrorMessage(err)
    if (state.sessions[id]) state.sessions[id].error = message
    showToast(`重新发送失败：${message}`)
    return false
  }
}

export async function stopSession(): Promise<void> {
  const id = state.activeSessionId
  if (!id) return
  try {
    await window.api.stop(id)
  } catch (err) {
    showToast(cleanErrorMessage(err))
  }
}

export async function setModel(model: string): Promise<void> {
  const id = state.activeSessionId
  if (!id) return
  if (state.sessions[id]) state.sessions[id].model = model || undefined
  try {
    await window.api.setModel(id, model)
  } catch (err) {
    showToast(cleanErrorMessage(err))
  }
}

export async function setPermissionMode(mode: PermissionMode): Promise<void> {
  const id = state.activeSessionId
  if (!id) return
  if (state.sessions[id]) state.sessions[id].permissionMode = mode
  try {
    await window.api.setPermissionMode(id, mode)
  } catch (err) {
    showToast(cleanErrorMessage(err))
  }
}

export async function respondPermission(decision: PermissionDecision): Promise<void> {
  const index = state.permissions.findIndex((p) => p.requestId === decision.requestId)
  if (index >= 0) state.permissions.splice(index, 1)
  try {
    await window.api.respondPermission(decision)
  } catch (err) {
    showToast(cleanErrorMessage(err))
  }
}

export async function respondQuestion(response: QuestionAnswer): Promise<void> {
  const index = state.questions.findIndex((q) => q.requestId === response.requestId)
  if (index >= 0) state.questions.splice(index, 1)
  try {
    await window.api.respondQuestion(response)
  } catch (err) {
    showToast(cleanErrorMessage(err))
  }
}

export async function loadSkills(workspaceId: string, force = false): Promise<void> {
  if (!workspaceId || state.skillsLoading[workspaceId]) return
  if (!force && state.skills[workspaceId]) return
  state.skillsLoading[workspaceId] = true
  try {
    const list = await window.api.listSkills(workspaceId)
    state.skills[workspaceId] = Array.isArray(list) ? list : []
  } catch (err) {
    console.warn('[skills] 加载技能列表失败', err)
    if (!state.skills[workspaceId]) state.skills[workspaceId] = []
  } finally {
    state.skillsLoading[workspaceId] = false
  }
}

export async function loadModels(force = false): Promise<void> {
  if (state.modelsLoading) return
  if (!force && state.models.length > 0) return
  state.modelsLoading = true
  try {
    const list = await window.api.listModels()
    state.models = Array.isArray(list) ? list : []
  } catch (err) {
    console.warn('[models] 加载模型列表失败', err)
  } finally {
    state.modelsLoading = false
  }
}

let previewSeq = 0

export async function openFilePreview(
  workspaceId: string | undefined,
  filePath: string
): Promise<void> {
  if (!workspaceId || !filePath) return
  state.sourceControlOpen = false
  state.gitTimelineOpen = false
  const seq = ++previewSeq
  const prev = state.filePreview
  const keepData = prev && prev.workspaceId === workspaceId && prev.path === filePath ? prev.data : null
  state.filePreview = {
    workspaceId,
    path: filePath,
    data: keepData,
    loading: true,
    error: null
  }
  try {
    const data = await window.api.readFile(workspaceId, filePath)
    if (seq !== previewSeq) return
    state.filePreview = {
      workspaceId,
      path: data.path,
      data,
      loading: false,
      error: null
    }
  } catch (err) {
    if (seq !== previewSeq) return
    state.filePreview = {
      workspaceId,
      path: filePath,
      data: null,
      loading: false,
      error: cleanErrorMessage(err)
    }
  }
}

export function closeFilePreview(): void {
  previewSeq++
  state.filePreview = null
}

export async function refreshFilePreview(): Promise<void> {
  const view = state.filePreview
  if (!view) return
  await openFilePreview(view.workspaceId, view.path)
}

export async function loadWorkspaceFiles(workspaceId: string, force = false): Promise<void> {
  if (!workspaceId || state.filesLoading[workspaceId]) return
  if (!force && state.files[workspaceId]) return
  state.filesLoading[workspaceId] = true
  try {
    const list = await window.api.listFiles(workspaceId)
    state.files[workspaceId] = Array.isArray(list) ? list : []
  } catch (err) {
    console.warn('[files] 加载文件列表失败', err)
    if (!state.files[workspaceId]) state.files[workspaceId] = []
  } finally {
    state.filesLoading[workspaceId] = false
  }
}

const gitPendingRefresh = new Set<string>()

export async function loadGitStatus(workspaceId: string, force = false): Promise<void> {
  if (!workspaceId) return
  if (state.gitLoading[workspaceId]) {
    if (force) gitPendingRefresh.add(workspaceId)
    return
  }
  if (!force && state.git[workspaceId]) return
  state.gitLoading[workspaceId] = true
  try {
    const status = await window.api.getGitStatus(workspaceId)
    if (status) state.git[workspaceId] = status
  } catch (err) {
    console.warn('[git] 读取分支状态失败', err)
  } finally {
    state.gitLoading[workspaceId] = false
    if (gitPendingRefresh.delete(workspaceId)) void loadGitStatus(workspaceId, true)
  }
}

export async function checkoutBranch(workspaceId: string, branch: string): Promise<boolean> {
  try {
    const switched = await window.api.checkoutBranch(workspaceId, branch)
    await loadGitStatus(workspaceId, true)
    if (state.gitChanges[workspaceId] || state.sourceControlOpen) {
      void loadGitChanges(workspaceId, true)
    }
    refreshGitLogIfVisible(workspaceId)
    showToast(`已切换到分支 ${switched || branch}`)
    return true
  } catch (err) {
    showToast(`切换分支失败：${cleanErrorMessage(err)}`)
    return false
  }
}

export async function commitWorkspaceChanges(workspaceId: string, push: boolean): Promise<boolean> {
  try {
    const res = await window.api.commitChanges(workspaceId, push)
    if (res.pulledOnly) {
      showToast(res.message || '已拉取远端更新')
    } else if (res.pushed) {
      const detail = res.autoPulled
        ? res.hash
          ? `已合并远端更新并推送 ${res.hash}`
          : `已合并远端更新并推送 ${res.branch}`
        : res.hash
          ? `已提交并推送 ${res.hash}`
          : `已推送 ${res.branch}`
      showToast(res.message ? `${detail}：${res.message}` : detail)
    } else {
      showToast(`已提交 ${res.hash}：${res.message}`)
    }
    return true
  } catch (err) {
    showToast(`${push ? '提交并推送' : '提交'}失败：${cleanErrorMessage(err)}`)
    return false
  } finally {
    await loadGitStatus(workspaceId, true)
    if (state.gitChanges[workspaceId] || state.sourceControlOpen) {
      void loadGitChanges(workspaceId, true)
    }
    refreshGitLogIfVisible(workspaceId)
  }
}

/** Git 时间线：拉取远端更新到本地（current 当前分支；all 全部分支） */
export async function pullGitRemote(workspaceId: string, scope: GitPullScope): Promise<boolean> {
  try {
    const res = await window.api.pullGitRemote(workspaceId, scope)
    showToast(res.summary)
    const ok = !res.conflict && res.branches.every((b) => b.status !== 'failed')
    return ok
  } catch (err) {
    showToast(`拉取失败：${cleanErrorMessage(err)}`)
    return false
  } finally {
    await loadGitStatus(workspaceId, true)
    if (state.gitChanges[workspaceId] || state.sourceControlOpen) {
      void loadGitChanges(workspaceId, true)
    }
    if (state.gitTimelineOpen && activeWorkspace.value?.id === workspaceId) {
      void loadGitLog(workspaceId, { force: true })
    }
  }
}

const gitChangesPending = new Set<string>()

export function toggleSourceControl(): void {
  setSourceControlOpen(!state.sourceControlOpen)
}

export function setSourceControlOpen(open: boolean): void {
  if (state.sourceControlOpen === open) return
  state.sourceControlOpen = open
  if (!open) return
  state.gitTimelineOpen = false
  if (state.filePreview) closeFilePreview()
  const workspaceId = activeWorkspace.value?.id
  if (workspaceId) {
    void loadGitChanges(workspaceId, true)
    void loadGitStatus(workspaceId, true)
  }
}

// ---- Git 时间线 ----

const GIT_LOG_PAGE_SIZE = 50
const GIT_LOG_MAX_REFRESH = 200
const gitLogPending = new Map<string, { all?: boolean; ref?: string }>()
const gitLogSeq = new Map<string, number>()

export function toggleGitTimeline(): void {
  setGitTimelineOpen(!state.gitTimelineOpen)
}

export function setGitTimelineOpen(open: boolean): void {
  if (state.gitTimelineOpen === open) return
  state.gitTimelineOpen = open
  if (!open) return
  state.sourceControlOpen = false
  if (state.filePreview) closeFilePreview()
}

/** 时间线面板打开且正展示该工作区时，刷新提交历史（提交 / 切分支 / 回合结束后调用） */
function refreshGitLogIfVisible(workspaceId: string): void {
  if (!workspaceId) return
  if (!state.gitTimelineOpen) return
  if (activeWorkspace.value?.id !== workspaceId) return
  void loadGitLog(workspaceId, { force: true })
}

export async function loadGitLog(
  workspaceId: string,
  options: { force?: boolean; more?: boolean; all?: boolean; ref?: string | null } = {}
): Promise<void> {
  if (!workspaceId) return
  const prev = state.gitLog[workspaceId]
  const scope: GitLogScope =
    options.all === undefined ? (prev?.scope === 'all' ? 'all' : 'head') : options.all ? 'all' : 'head'
  const ref = scope === 'head' ? options.ref?.trim() || undefined : undefined
  const sameTarget = (log: GitLog | undefined): boolean =>
    Boolean(log && log.scope === scope && (scope === 'all' || (log.ref ?? undefined) === ref))

  if (options.more) {
    if (!prev || !sameTarget(prev) || !prev.hasMore) return
    if (state.gitLogMoreLoading[workspaceId] || state.gitLogLoading[workspaceId]) return
    state.gitLogMoreLoading[workspaceId] = true
    try {
      const next = await window.api.getGitLog(workspaceId, {
        limit: GIT_LOG_PAGE_SIZE,
        skip: prev.commits.length,
        all: scope === 'all',
        ref
      })
      const cur = state.gitLog[workspaceId]
      if (sameTarget(cur)) {
        const seen = new Set(cur!.commits.map((c) => c.hash))
        state.gitLog[workspaceId] = {
          ...next,
          // 分页期间出现新提交时，跳过已经展示过的条目
          commits: [...cur!.commits, ...next.commits.filter((c) => !seen.has(c.hash))]
        }
      }
    } catch (err) {
      console.warn('[git] 加载更多提交失败', err)
    } finally {
      state.gitLogMoreLoading[workspaceId] = false
      runPendingGitLog(workspaceId)
    }
    return
  }

  if (state.gitLogLoading[workspaceId] || state.gitLogMoreLoading[workspaceId]) {
    if (options.force) gitLogPending.set(workspaceId, { all: options.all, ref })
    return
  }
  if (!options.force && sameTarget(prev)) return

  const seq = (gitLogSeq.get(workspaceId) ?? 0) + 1
  gitLogSeq.set(workspaceId, seq)
  state.gitLogLoading[workspaceId] = true
  try {
    const sameScope = sameTarget(prev)
    // 刷新时保留已「加载更多」的范围，避免列表回缩
    const limit = sameScope
      ? Math.min(GIT_LOG_MAX_REFRESH, Math.max(GIT_LOG_PAGE_SIZE, prev?.commits.length ?? 0))
      : GIT_LOG_PAGE_SIZE
    const log = await window.api.getGitLog(workspaceId, {
      limit,
      skip: 0,
      all: scope === 'all',
      ref
    })
    if (gitLogSeq.get(workspaceId) !== seq) return
    state.gitLog[workspaceId] = log
  } catch (err) {
    console.warn('[git] 读取提交历史失败', err)
  } finally {
    state.gitLogLoading[workspaceId] = false
    if (gitLogSeq.get(workspaceId) === seq) runPendingGitLog(workspaceId)
  }
}

function runPendingGitLog(workspaceId: string): void {
  const pending = gitLogPending.get(workspaceId)
  if (!pending) return
  gitLogPending.delete(workspaceId)
  if (state.gitLogLoading[workspaceId] || state.gitLogMoreLoading[workspaceId]) return
  void loadGitLog(workspaceId, { force: true, all: pending.all, ref: pending.ref })
}

/** 拉取工作区的暂存 / 未暂存改动列表 */
export async function loadGitChanges(workspaceId: string, force = false): Promise<void> {
  if (!workspaceId) return
  if (state.gitChangesLoading[workspaceId]) {
    if (force) gitChangesPending.add(workspaceId)
    return
  }
  if (!force && state.gitChanges[workspaceId]) return
  state.gitChangesLoading[workspaceId] = true
  try {
    const changes = await window.api.getGitChanges(workspaceId)
    if (changes) {
      state.gitChanges[workspaceId] = changes
      const status = state.git[workspaceId]
      if (status && status.isGit === changes.isGit) {
        const count = new Set([...changes.staged, ...changes.unstaged].map((c) => c.path)).size
        status.dirty = count > 0
        status.changedFiles = count
      }
    }
  } catch (err) {
    console.warn('[git] 读取改动列表失败', err)
  } finally {
    state.gitChangesLoading[workspaceId] = false
    if (gitChangesPending.delete(workspaceId)) void loadGitChanges(workspaceId, true)
  }
}

async function reloadGitAfterMutation(workspaceId: string): Promise<void> {
  await Promise.all([loadGitChanges(workspaceId, true), loadGitStatus(workspaceId, true)])
}

export async function stageGitPaths(workspaceId: string, paths: string[]): Promise<boolean> {
  const list = [...paths]
  try {
    await window.api.stageGitPaths(workspaceId, list)
    return true
  } catch (err) {
    showToast(`暂存失败：${cleanErrorMessage(err)}`)
    return false
  } finally {
    await reloadGitAfterMutation(workspaceId)
  }
}

export async function unstageGitPaths(workspaceId: string, paths: string[]): Promise<boolean> {
  const list = [...paths]
  try {
    await window.api.unstageGitPaths(workspaceId, list)
    return true
  } catch (err) {
    showToast(`取消暂存失败：${cleanErrorMessage(err)}`)
    return false
  } finally {
    await reloadGitAfterMutation(workspaceId)
  }
}

export async function discardGitPaths(workspaceId: string, paths: string[]): Promise<boolean> {
  const list = [...paths]
  try {
    await window.api.discardGitPaths(workspaceId, list)
    const label = list.length === 1 ? list[0] : `${list.length} 个文件`
    showToast(`已放弃对 ${label} 的更改`)
    return true
  } catch (err) {
    showToast(`放弃更改失败：${cleanErrorMessage(err)}`)
    return false
  } finally {
    await reloadGitAfterMutation(workspaceId)
  }
}

/** 便捷查询：按路径在改动列表里定位文件 */
export function findGitChange(
  changes: GitChanges | undefined,
  path: string,
  staged: boolean
): GitChange | undefined {
  if (!changes) return undefined
  return (staged ? changes.staged : changes.unstaged).find((c) => c.path === path)
}

function applyTerminalPatch(tab: TerminalTabView, patch: TerminalPatch): void {
  tab.cwd = patch.cwd
  tab.running = patch.running
  tab.command = patch.command
  tab.exitCode = patch.exitCode
}

function trimTerminalChunks(tab: TerminalTabView): void {
  let total = terminalCharCounts.get(tab.id) ?? 0
  while (tab.chunks.length > 1 && total > MAX_TERMINAL_RENDER_CHARS) {
    const removed = tab.chunks.shift()
    if (!removed) break
    total -= removed.text.length
  }
  terminalCharCounts.set(tab.id, Math.max(0, total))
}

function setTerminalTabView(snapshot: TerminalState): TerminalTabView {
  const chunks = snapshot.chunks.map((chunk) => ({ ...chunk }))
  const view: TerminalTabView = {
    id: snapshot.id,
    workspaceId: snapshot.workspaceId,
    cwd: snapshot.cwd,
    running: snapshot.running,
    command: snapshot.command,
    exitCode: snapshot.exitCode,
    chunks
  }
  state.terminals[view.id] = view
  terminalCharCounts.set(
    view.id,
    chunks.reduce((sum, chunk) => sum + chunk.text.length, 0)
  )
  trimTerminalChunks(view)
  const order = state.workspaceTerminals[view.workspaceId] ?? []
  if (!order.includes(view.id)) {
    state.workspaceTerminals[view.workspaceId] = [...order, view.id]
  }
  return view
}

function replaceWorkspaceTerminals(workspaceId: string, list: TerminalState[]): void {
  const previous = state.workspaceTerminals[workspaceId] ?? []
  const nextIds = list.map((snapshot) => snapshot.id)
  for (const oldId of previous) {
    if (!nextIds.includes(oldId)) {
      delete state.terminals[oldId]
      terminalCharCounts.delete(oldId)
    }
  }
  for (const snapshot of list) setTerminalTabView(snapshot)
  state.workspaceTerminals[workspaceId] = nextIds
  const active = state.activeTerminalByWorkspace[workspaceId]
  if (!active || !nextIds.includes(active)) {
    state.activeTerminalByWorkspace[workspaceId] = nextIds[nextIds.length - 1] ?? null
  }
}

export function setTerminalOpen(open: boolean): void {
  state.terminalOpen = open
  if (!open) state.terminalMaximized = false
  persistTerminalOpen()
}

export function toggleTerminalPanel(): void {
  setTerminalOpen(!state.terminalOpen)
}

export function setTerminalMaximized(maximized: boolean): void {
  state.terminalMaximized = maximized
}

export function toggleTerminalMaximized(): void {
  state.terminalMaximized = !state.terminalMaximized
}

export function setTerminalHeight(height: number): void {
  const clamped = Math.max(140, Math.min(900, Math.round(height)))
  state.terminalHeight = clamped
  try {
    localStorage.setItem(TERMINAL_HEIGHT_KEY, String(clamped))
  } catch {
    // 忽略持久化失败
  }
}

/** 首次为工作区打开终端面板时，拉取已有终端；没有则新建一个 */
export function ensureTerminal(workspaceId: string): Promise<void> {
  if (!workspaceId) return Promise.resolve()
  const inflight = terminalEnsuring.get(workspaceId)
  if (inflight) return inflight
  const task = (async () => {
    try {
      const list = await window.api.listTerminals(workspaceId)
      replaceWorkspaceTerminals(workspaceId, Array.isArray(list) ? list : [])
      if ((state.workspaceTerminals[workspaceId] ?? []).length === 0) {
        const created = await window.api.createTerminal(workspaceId)
        const view = setTerminalTabView(created)
        state.activeTerminalByWorkspace[workspaceId] = view.id
      }
      void loadTerminalScripts(workspaceId)
    } catch (err) {
      showToast(`打开终端失败：${cleanErrorMessage(err)}`)
    } finally {
      terminalEnsuring.delete(workspaceId)
    }
  })()
  terminalEnsuring.set(workspaceId, task)
  return task
}

export async function createTerminal(workspaceId: string): Promise<string | null> {
  if (!workspaceId) return null
  try {
    const snapshot = await window.api.createTerminal(workspaceId)
    const view = setTerminalTabView(snapshot)
    state.activeTerminalByWorkspace[workspaceId] = view.id
    state.terminalOpen = true
    persistTerminalOpen()
    return view.id
  } catch (err) {
    showToast(`新建终端失败：${cleanErrorMessage(err)}`)
    return null
  }
}

export async function closeTerminal(terminalId: string): Promise<void> {
  const tab = state.terminals[terminalId]
  if (!tab) return
  const workspaceId = tab.workspaceId
  try {
    await window.api.closeTerminal(terminalId)
  } catch (err) {
    console.warn('[terminal] 关闭终端失败', err)
  }
  delete state.terminals[terminalId]
  terminalCharCounts.delete(terminalId)
  const remaining = (state.workspaceTerminals[workspaceId] ?? []).filter((id) => id !== terminalId)
  state.workspaceTerminals[workspaceId] = remaining
  if (state.activeTerminalByWorkspace[workspaceId] === terminalId) {
    state.activeTerminalByWorkspace[workspaceId] = remaining[remaining.length - 1] ?? null
  }
}

export async function runTerminalCommand(terminalId: string, command: string): Promise<boolean> {
  const tab = state.terminals[terminalId]
  if (!tab) return false
  const trimmed = command.trim()
  if (!trimmed) return false
  if (tab.running) {
    showToast('当前终端正在执行命令，请先停止或新建终端')
    return false
  }
  try {
    await window.api.runTerminalCommand(terminalId, trimmed)
    return true
  } catch (err) {
    showToast(`执行失败：${cleanErrorMessage(err)}`)
    return false
  }
}

export async function sendTerminalInput(terminalId: string, data: string): Promise<boolean> {
  try {
    await window.api.sendTerminalInput(terminalId, data)
    return true
  } catch (err) {
    showToast(`发送输入失败：${cleanErrorMessage(err)}`)
    return false
  }
}

export async function stopTerminal(terminalId: string): Promise<void> {
  try {
    await window.api.stopTerminal(terminalId)
  } catch (err) {
    showToast(`停止失败：${cleanErrorMessage(err)}`)
  }
}

export async function clearTerminal(terminalId: string): Promise<void> {
  const tab = state.terminals[terminalId]
  if (tab) {
    tab.chunks = []
    terminalCharCounts.set(terminalId, 0)
  }
  try {
    await window.api.clearTerminal(terminalId)
  } catch (err) {
    showToast(`清空失败：${cleanErrorMessage(err)}`)
  }
}

export async function loadTerminalScripts(workspaceId: string): Promise<void> {
  if (!workspaceId) return
  try {
    const list = await window.api.listTerminalScripts(workspaceId)
    state.terminalScripts[workspaceId] = Array.isArray(list) ? list : []
  } catch (err) {
    console.warn('[terminal] 读取脚本列表失败', err)
    state.terminalScripts[workspaceId] = []
  }
}

export function sessionsOfWorkspace(workspaceId: string): SessionState[] {
  return Object.values(state.sessions)
    .filter((s) => s.workspaceId === workspaceId && !s.archived)
    .sort((a, b) => {
      const ao = a.order ?? Number.MAX_SAFE_INTEGER
      const bo = b.order ?? Number.MAX_SAFE_INTEGER
      if (ao !== bo) return ao - bo
      return b.updatedAt - a.updatedAt
    })
}

export function archivedSessions(): SessionState[] {
  return Object.values(state.sessions)
    .filter((s) => s.archived === true)
    .sort((a, b) => b.updatedAt - a.updatedAt)
}

export function workspaceOfSession(session: SessionState | null): Workspace | undefined {
  if (!session) return undefined
  return state.workspaces.find((w) => w.id === session.workspaceId)
}

export const activeSession = computed<SessionState | null>(() =>
  state.activeSessionId ? state.sessions[state.activeSessionId] ?? null : null
)

export const activeMessages = computed<ChatMessage[]>(() =>
  state.activeSessionId ? state.messages[state.activeSessionId] ?? [] : []
)

export const activeWorkspace = computed<Workspace | undefined>(() =>
  workspaceOfSession(activeSession.value)
)

export const activeRunning = computed<boolean>(() => activeSession.value?.running ?? false)

export function sessionTitle(sessionId: string): string {
  return state.sessions[sessionId]?.title ?? '对话'
}

/** 该会话是否正在等待用户回答问卷或确认权限 */
export function sessionPendingInput(sessionId: string): 'question' | 'permission' | null {
  if (state.questions.some((q) => q.sessionId === sessionId)) return 'question'
  if (state.permissions.some((p) => p.sessionId === sessionId)) return 'permission'
  return null
}

function applyProviderState(next: ClaudeProviderState): void {
  state.providers = Array.isArray(next.providers) ? next.providers : []
  state.currentProviderId = next.currentId ?? null
  state.providersSettingsPath = next.settingsPath ?? ''
}

export async function loadProviders(): Promise<void> {
  try {
    applyProviderState(await window.api.listProviders())
  } catch (err) {
    console.warn('[providers] 读取中转站配置失败', err)
  }
}

export function openProviderDialog(): void {
  state.providerDialogOpen = true
  void loadProviders()
}

export function closeProviderDialog(): void {
  state.providerDialogOpen = false
}

export async function saveProvider(
  id: string | null,
  input: ClaudeProviderInput
): Promise<boolean> {
  try {
    const next = id
      ? await window.api.updateProvider(id, input)
      : await window.api.createProvider(input)
    const wasCurrent = id !== null && state.currentProviderId === id
    applyProviderState(next)
    showToast(id ? '配置已保存' : '已新增中转站配置')
    if (wasCurrent) void loadModels()
    return true
  } catch (err) {
    showToast(cleanErrorMessage(err))
    return false
  }
}

export async function removeProvider(id: string): Promise<void> {
  try {
    applyProviderState(await window.api.deleteProvider(id))
    showToast('配置已删除')
  } catch (err) {
    showToast(cleanErrorMessage(err))
  }
}

export async function switchProvider(id: string): Promise<boolean> {
  try {
    const next = await window.api.switchProvider(id)
    applyProviderState(next)
    const name = next.providers.find((p) => p.id === id)?.name ?? ''
    showToast(`已切换到「${name}」`)
    void loadModels()
    return true
  } catch (err) {
    showToast(cleanErrorMessage(err))
    return false
  }
}

export async function clearProviderSelection(): Promise<boolean> {
  try {
    const next = await window.api.clearProviderSelection()
    applyProviderState(next)
    showToast('已切换为不使用中转站（Claude 默认配置）')
    void loadModels()
    return true
  } catch (err) {
    showToast(cleanErrorMessage(err))
    return false
  }
}

export async function testProvider(input: ClaudeProviderInput): Promise<ProviderTestResult> {
  try {
    // IPC 结构化克隆无法传输 Vue 响应式 Proxy，这里先拷贝成普通对象
    const rawEnv = input?.env && typeof input.env === 'object' ? input.env : {}
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries(rawEnv)) {
      if (value !== null && value !== undefined) env[String(key)] = String(value)
    }
    const payload: ClaudeProviderInput = {
      name: typeof input?.name === 'string' ? input.name : '',
      env
    }
    return await window.api.testProvider(payload)
  } catch (err) {
    return { ok: false, message: cleanErrorMessage(err) }
  }
}
