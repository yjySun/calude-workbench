import { computed, reactive } from 'vue'
import type {
  ChatMessage,
  FileAttachment,
  FilePreview,
  GitStatus,
  ImageAttachment,
  ModelOption,
  PermissionDecision,
  PermissionMode,
  PermissionRequest,
  QuestionAnswer,
  QuestionRequest,
  RecentWorkspace,
  SessionState,
  SlashCommandInfo,
  ThemeSource,
  TextBlock,
  UsageEntry,
  Workspace
} from '@shared/types'

export interface FilePreviewView {
  workspaceId: string
  /** 请求的路径（预览加载成功后为相对工作区的路径） */
  path: string
  data: FilePreview | null
  loading: boolean
  error: string | null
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
  /** 侧边栏文件预览面板 */
  filePreview: FilePreviewView | null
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
  filePreview: null
})

let toastTimer: ReturnType<typeof setTimeout> | null = null
let listenersRegistered = false

const THEME_KEY = 'cw-theme'
const NOTIFY_KEY = 'cw-notify-enabled'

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
  if (state.activeSessionId === sessionId) {
    const next = mostRecentSession()
    state.activeSessionId = next?.id ?? null
    void window.api.setActiveSession(state.activeSessionId)
    if (state.activeSessionId) void loadSession(state.activeSessionId)
  }
}

function mostRecentSession(): SessionState | null {
  const active = Object.values(state.sessions).filter((s) => !s.archived)
  const all = (active.length > 0 ? active : Object.values(state.sessions)).sort(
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
      if (isViewingSession(patch.sessionId)) {
        delete state.unread[patch.sessionId]
      } else {
        state.unread[patch.sessionId] = true
        notifyTurnFinished(patch.sessionId)
      }
    }
  })

  window.api.onSessionMessages((update) => {
    upsertMessages(update.sessionId, update.messages)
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
    for (const id of sessionIds) {
      delete state.sessions[id]
      delete state.messages[id]
      delete state.loaded[id]
      delete state.drafts[id]
      delete state.unread[id]
    }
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
}

export async function initApp(): Promise<void> {
  if (state.ready) return
  loadNotifyPreference()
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
  for (const ws of state.workspaces) void loadGitStatus(ws.id)
  const notifiedSession = pendingNotifySessionId && state.sessions[pendingNotifySessionId]
    ? pendingNotifySessionId
    : null
  pendingNotifySessionId = null
  const preferred = notifiedSession
    ?? (data.lastActiveSessionId && state.sessions[data.lastActiveSessionId]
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
    if (workspace && !state.workspaces.some((w) => w.id === workspace.id)) {
      state.workspaces.unshift(workspace)
    }
    if (workspace) {
      state.collapsed[workspace.id] = false
      void loadGitStatus(workspace.id)
    }
    return workspace
  } catch (err) {
    showToast(cleanErrorMessage(err))
    return null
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
    await window.api.checkoutBranch(workspaceId, branch)
    await loadGitStatus(workspaceId, true)
    showToast(`已切换到分支 ${branch}`)
    return true
  } catch (err) {
    showToast(`切换分支失败：${cleanErrorMessage(err)}`)
    return false
  }
}

export async function commitWorkspaceChanges(workspaceId: string, push: boolean): Promise<boolean> {
  try {
    const res = await window.api.commitChanges(workspaceId, push)
    if (res.pushed) {
      const detail = res.hash ? `已提交并推送 ${res.hash}` : `已推送 ${res.branch}`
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
