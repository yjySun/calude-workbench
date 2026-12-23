<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  Archive,
  ArchiveRestore,
  Bell,
  BellOff,
  ChevronDown,
  ChevronRight,
  Copy,
  Folder,
  FolderOpen,
  Loader2,
  MessageCircleQuestionMark,
  Pencil,
  Plus,
  Search,
  Server,
  ShieldAlert,
  Trash2,
  X
} from 'lucide-vue-next'
import type { RecentWorkspace, SessionState, Workspace } from '@shared/types'
import {
  addWorkspace,
  archivedSessions,
  createSession,
  deleteSession,
  deleteSessions,
  listRecentWorkspaces,
  openFolder,
  openProviderDialog,
  removeRecentWorkspace,
  removeWorkspace,
  renameSession,
  reorderSessions,
  reorderWorkspaces,
  selectSession,
  sessionsOfWorkspace,
  sessionPendingInput,
  setNotifyEnabled,
  setSessionArchived,
  setSessionsArchived,
  setWorkspaceArchived,
  showToast,
  state
} from '../store'
import ThemeToggle from './ThemeToggle.vue'

const MAX_VISIBLE = 5

const now = ref(Date.now())
const recentOpen = ref(false)
const recentList = ref<RecentWorkspace[]>([])
const projectSection = ref<HTMLElement | null>(null)
type ContextMenuState =
  | { kind: 'workspace'; workspaceId: string; x: number; y: number }
  | { kind: 'sessions'; sessionIds: string[]; x: number; y: number }
const contextMenu = ref<ContextMenuState | null>(null)
const CONTEXT_MENU_WIDTH = 168

const selectedSessionIds = ref<Set<string>>(new Set())
const selectionAnchorId = ref<string | null>(null)

/* 会话重命名：行内输入框 */
const editingSessionId = ref<string | null>(null)
const editingTitle = ref('')
let renameInput: HTMLInputElement | null = null

function setRenameInput(el: unknown): void {
  if (el instanceof HTMLInputElement) renameInput = el
}

function startRename(session: SessionState): void {
  closeContextMenu()
  editingSessionId.value = session.id
  editingTitle.value = session.title
  void nextTick(() => {
    renameInput?.focus()
    renameInput?.select()
  })
}

function finishRename(): void {
  editingSessionId.value = null
  renameInput = null
}

function cancelRename(): void {
  if (!editingSessionId.value) return
  finishRename()
}

async function commitRename(sessionId: string): Promise<void> {
  if (editingSessionId.value !== sessionId) return
  const title = editingTitle.value.trim()
  finishRename()
  if (!title) return
  await renameSession(sessionId, title)
}

function closeContextMenu(): void {
  contextMenu.value = null
}

function clearSelection(): void {
  if (selectedSessionIds.value.size === 0 && selectionAnchorId.value === null) return
  selectedSessionIds.value = new Set()
  selectionAnchorId.value = null
}

function onDocMousedown(e: MouseEvent): void {
  if (contextMenu.value) closeContextMenu()
  if (selectedSessionIds.value.size > 0) {
    const target = e.target instanceof Element ? e.target : null
    if (!target?.closest('.session-item, .context-menu')) clearSelection()
  }
  if (!recentOpen.value) return
  const el = projectSection.value
  if (el && e.target instanceof Node && el.contains(e.target)) return
  recentOpen.value = false
}

function onDocKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    if (contextMenu.value) closeContextMenu()
    else if (selectedSessionIds.value.size > 0) clearSelection()
    if (recentOpen.value) recentOpen.value = false
  }
}

let clock: ReturnType<typeof setInterval> | null = null
onMounted(() => {
  clock = setInterval(() => {
    now.value = Date.now()
  }, 30_000)
  document.addEventListener('mousedown', onDocMousedown)
  document.addEventListener('keydown', onDocKeydown)
})
onBeforeUnmount(() => {
  if (clock) clearInterval(clock)
  document.removeEventListener('mousedown', onDocMousedown)
  document.removeEventListener('keydown', onDocKeydown)
})

function startOfDay(ts: number): number {
  const d = new Date(ts)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

/** 本地时区，周一为一周的开始 */
function startOfWeek(ts: number): number {
  const d = new Date(ts)
  const offset = (d.getDay() + 6) % 7
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - offset).getTime()
}

const usageTotals = computed(() => {
  const dayStart = startOfDay(now.value)
  const weekStart = startOfWeek(now.value)
  let todayCost = 0
  let todayTokens = 0
  let weekCost = 0
  let weekTokens = 0
  for (const entry of state.usage) {
    if (entry.t < weekStart) continue
    weekCost += entry.costUsd
    weekTokens += entry.tokens
    if (entry.t >= dayStart) {
      todayCost += entry.costUsd
      todayTokens += entry.tokens
    }
  }
  return { todayCost, todayTokens, weekCost, weekTokens }
})

function formatUsd(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '$0.00'
  if (value < 0.01) return `$${value.toFixed(4)}`
  if (value < 100) return `$${value.toFixed(2)}`
  return `$${Math.round(value)}`
}

function formatTokens(value: number): string {
  const n = Math.max(0, Math.round(value))
  if (n < 1000) return `${n} tokens`
  if (n < 1_000_000) {
    const k = n / 1000
    return `${k < 100 ? k.toFixed(1) : Math.round(k)}K tokens`
  }
  if (n < 1_000_000_000) {
    const m = n / 1_000_000
    return `${m < 100 ? m.toFixed(2) : Math.round(m)}M tokens`
  }
  return `${(n / 1_000_000_000).toFixed(2)}B tokens`
}

const usageRows = computed(() => {
  const t = usageTotals.value
  const hasWeek = t.weekCost > 0 || t.weekTokens > 0
  const todayRatio = hasWeek
    ? t.weekCost > 0
      ? t.todayCost / t.weekCost
      : t.weekTokens > 0
        ? t.todayTokens / t.weekTokens
        : 0
    : 0
  return [
    {
      key: 'today',
      label: '今天',
      cost: formatUsd(t.todayCost),
      tokens: formatTokens(t.todayTokens),
      pct: Math.min(100, Math.max(0, todayRatio * 100)),
      tip: `今天：$${t.todayCost.toFixed(4)} · ${t.todayTokens.toLocaleString()} tokens`
    },
    {
      key: 'week',
      label: '本周',
      cost: formatUsd(t.weekCost),
      tokens: formatTokens(t.weekTokens),
      pct: hasWeek ? 100 : 0,
      tip: `本周：$${t.weekCost.toFixed(4)} · ${t.weekTokens.toLocaleString()} tokens`
    }
  ]
})

const query = computed(() => state.searchQuery.trim().toLowerCase())

const currentProviderName = computed(() => {
  const current = state.providers.find((p) => p.id === state.currentProviderId)
  return current?.name ?? ''
})

function matchesQuery(session: SessionState): boolean {
  if (!query.value) return true
  return session.title.toLowerCase().includes(query.value)
}

const activeWorkspaces = computed<Workspace[]>(() => state.workspaces.filter((w) => !w.archived))

function matchesWorkspaceQuery(ws: Workspace): boolean {
  if (!query.value) return true
  if (ws.name.toLowerCase().includes(query.value)) return true
  return Object.values(state.sessions).some(
    (s) => s.workspaceId === ws.id && matchesQuery(s)
  )
}

const visibleWorkspaces = computed<Workspace[]>(() => {
  if (!query.value) return activeWorkspaces.value
  return activeWorkspaces.value.filter((ws) => sessionsOfWorkspace(ws.id).some(matchesQuery))
})

const archivedWorkspaces = computed<Workspace[]>(() =>
  state.workspaces.filter((w) => w.archived === true && matchesWorkspaceQuery(w))
)
const archivedList = computed(() => archivedSessions().filter(matchesQuery))
const archivedCount = computed(
  () => state.workspaces.filter((w) => w.archived === true).length + archivedSessions().length
)

function isCollapsed(id: string): boolean {
  return state.collapsed[id] === true
}

function toggleCollapse(id: string): void {
  state.collapsed[id] = !isCollapsed(id)
}

function isExpanded(id: string): boolean {
  return state.expandedWorkspaces[id] === true
}

function visibleSessionsOf(ws: Workspace): SessionState[] {
  return sessionsOfWorkspace(ws.id).filter(matchesQuery)
}

/** 折叠状态下超出上限时，正在执行的会话始终优先展示，避免被「显示其余」隐藏 */
function shownSessions(ws: Workspace): SessionState[] {
  const list = visibleSessionsOf(ws)
  if (query.value || isExpanded(ws.id)) return list
  const head = list.slice(0, MAX_VISIBLE)
  const extraRunning = list.slice(MAX_VISIBLE).filter((s) => s.running)
  return [...head, ...extraRunning]
}

function moreCount(ws: Workspace): number {
  if (query.value || isExpanded(ws.id)) return 0
  const hidden = visibleSessionsOf(ws).slice(MAX_VISIBLE)
  return hidden.filter((s) => !s.running).length
}

function runningCount(ws: Workspace): number {
  return sessionsOfWorkspace(ws.id).filter((s) => s.running).length
}

function workspaceName(id: string): string {
  return state.workspaces.find((w) => w.id === id)?.name ?? ''
}

function formatRelativeTime(ts: number, current: number): string {
  const diff = current - ts
  if (diff < 60_000) return '刚刚'
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  const d = new Date(ts)
  const today = new Date(current)
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()
  const startOfDay = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const days = Math.round((startOfToday - startOfDay) / 86_400_000)
  if (days <= 1) return '昨天'
  if (days < 7) return `${days} 天前`
  return `${d.getMonth() + 1}/${d.getDate()}`
}

async function onQuickNewSession(): Promise<void> {
  let wsId: string | undefined
  if (state.activeSessionId) wsId = state.sessions[state.activeSessionId]?.workspaceId
  if (!wsId) wsId = activeWorkspaces.value[0]?.id
  if (!wsId) {
    const ws = await addWorkspace()
    wsId = ws?.id
  }
  if (wsId) await onNewSession(wsId)
}

async function refreshRecent(): Promise<void> {
  recentList.value = await listRecentWorkspaces()
}

async function onAddWorkspace(): Promise<void> {
  if (recentOpen.value) {
    recentOpen.value = false
    return
  }
  await refreshRecent()
  if (recentList.value.length === 0) {
    await addWorkspace()
    await refreshRecent()
    return
  }
  recentOpen.value = true
}

function isWorkspaceAdded(item: RecentWorkspace): boolean {
  return state.workspaces.some((w) => w.path === item.path)
}

async function onPickRecent(item: RecentWorkspace): Promise<void> {
  recentOpen.value = false
  await addWorkspace(item.path)
  await refreshRecent()
}

async function onRemoveRecent(item: RecentWorkspace): Promise<void> {
  await removeRecentWorkspace(item.path)
  await refreshRecent()
  showToast(`已从最近列表移除「${item.name}」`)
}

async function onBrowseWorkspace(): Promise<void> {
  recentOpen.value = false
  const ws = await addWorkspace()
  if (ws) await refreshRecent()
}

async function onNewSession(workspaceId: string): Promise<void> {
  try {
    await createSession(workspaceId)
  } catch (err) {
    console.error(err)
  }
}

async function onRemoveWorkspace(workspace: Workspace): Promise<void> {
  const ok = window.confirm(`移除工作区「${workspace.name}」？\n其下的所有对话记录也会一并删除。`)
  if (!ok) return
  await removeWorkspace(workspace.id)
}

function onWorkspaceContextMenu(e: MouseEvent, workspace: Workspace): void {
  e.preventDefault()
  recentOpen.value = false
  const itemCount = 4 // 打开所在文件夹、复制全路径、归档/取消归档、删除
  const height = 8 + itemCount * 28 + 9
  const x = Math.min(e.clientX, window.innerWidth - CONTEXT_MENU_WIDTH - 8)
  const y = Math.min(e.clientY, window.innerHeight - height - 8)
  contextMenu.value = {
    kind: 'workspace',
    workspaceId: workspace.id,
    x: Math.max(8, x),
    y: Math.max(8, y)
  }
}

async function onArchiveWorkspace(workspace: Workspace): Promise<void> {
  await setWorkspaceArchived(workspace.id, true)
  showToast(`已归档项目「${workspace.name}」`)
}

async function onUnarchiveWorkspace(workspace: Workspace): Promise<void> {
  await setWorkspaceArchived(workspace.id, false)
  showToast(`已取消归档项目「${workspace.name}」`)
}

function onContextArchiveWorkspace(): void {
  const ws = contextWorkspace()
  closeContextMenu()
  if (!ws) return
  if (ws.archived) void onUnarchiveWorkspace(ws)
  else void onArchiveWorkspace(ws)
}

function workspaceSessionCount(ws: Workspace): number {
  return sessionsOfWorkspace(ws.id).length
}

function contextWorkspace(): Workspace | undefined {
  const menu = contextMenu.value
  if (!menu || menu.kind !== 'workspace') return undefined
  return state.workspaces.find((w) => w.id === menu.workspaceId)
}

const contextWorkspaceArchived = computed(() => contextWorkspace()?.archived === true)

function onContextOpenFolder(): void {
  const ws = contextWorkspace()
  closeContextMenu()
  if (ws) void openFolder(ws.path)
}

function onContextRemoveWorkspace(): void {
  const ws = contextWorkspace()
  closeContextMenu()
  if (ws) void onRemoveWorkspace(ws)
}

async function onContextCopyPath(): Promise<void> {
  const ws = contextWorkspace()
  closeContextMenu()
  if (!ws) return
  try {
    await window.api.copyText(ws.path)
    showToast(`已复制项目全路径：${ws.path}`)
  } catch {
    showToast('复制失败')
  }
}

async function onDeleteSession(sessionId: string, title: string): Promise<void> {
  const ok = window.confirm(`删除对话「${title}」？\n该对话的本地记录将被删除，且无法恢复。`)
  if (!ok) return
  await deleteSession(sessionId)
  dropSelected(sessionId)
}

async function onArchive(session: SessionState): Promise<void> {
  await setSessionArchived(session.id, true)
  dropSelected(session.id)
}

function onSelectSession(sessionId: string): void {
  state.searchQuery = ''
  void selectSession(sessionId)
}

/* 多选：仅限同一项目（工作区）内。⌘/Ctrl+左键切换单项，Shift+左键按当前可见顺序选中区间，右键出批量菜单 */
function isSelected(sessionId: string): boolean {
  return selectedSessionIds.value.has(sessionId)
}

function selectionWorkspaceId(): string | null {
  for (const id of selectedSessionIds.value) {
    const wsId = state.sessions[id]?.workspaceId
    if (wsId) return wsId
  }
  return null
}

function dropSelected(sessionId: string): void {
  if (!selectedSessionIds.value.has(sessionId)) return
  const next = new Set(selectedSessionIds.value)
  next.delete(sessionId)
  selectedSessionIds.value = next
  if (next.size === 0) selectionAnchorId.value = null
}

function toggleSelected(sessionId: string): void {
  const session = state.sessions[sessionId]
  if (!session) return
  const next = new Set(selectedSessionIds.value)
  if (next.has(sessionId)) {
    next.delete(sessionId)
  } else {
    const wsId = selectionWorkspaceId()
    // 跨项目不允许累加：选区换到新项目时只保留当前点击项
    if (wsId && wsId !== session.workspaceId) next.clear()
    next.add(sessionId)
  }
  selectedSessionIds.value = next
  selectionAnchorId.value = next.size === 0 ? null : sessionId
}

/** 与 DOM 渲染顺序一致：已归档（展开时）在前，其后是各工作区的可见会话 */
const visibleSessionOrder = computed<string[]>(() => {
  const ids: string[] = []
  if (state.archivedOpen) {
    for (const session of archivedList.value) ids.push(session.id)
  }
  for (const ws of visibleWorkspaces.value) {
    if (isCollapsed(ws.id) && !query.value) continue
    for (const session of shownSessions(ws)) ids.push(session.id)
  }
  return ids
})

function selectRangeTo(sessionId: string): void {
  const session = state.sessions[sessionId]
  const order = visibleSessionOrder.value
  if (!session || order.indexOf(sessionId) < 0) {
    clearSelection()
    return
  }
  // 范围只在点击项所属项目内计算，跨项目不会选中
  const scoped = order.filter((id) => state.sessions[id]?.workspaceId === session.workspaceId)
  const targetIdx = scoped.indexOf(sessionId)
  let anchor = selectionAnchorId.value
  let anchorIdx = anchor ? scoped.indexOf(anchor) : -1
  if (anchorIdx < 0) {
    // 没有显式锚点（或锚点在别的项目）时，把当前打开的对话当作起点：只要它是「选中/高亮」状态即可
    const active = state.activeSessionId
    const activeIdx = active ? scoped.indexOf(active) : -1
    if (activeIdx >= 0) {
      anchor = active
      anchorIdx = activeIdx
    }
  }
  if (anchorIdx < 0) {
    selectedSessionIds.value = new Set([sessionId])
    selectionAnchorId.value = sessionId
    return
  }
  selectionAnchorId.value = anchor
  const start = Math.min(anchorIdx, targetIdx)
  const end = Math.max(anchorIdx, targetIdx)
  selectedSessionIds.value = new Set(scoped.slice(start, end + 1))
}

function onSessionClick(e: MouseEvent, session: SessionState): void {
  if (e.metaKey || e.ctrlKey) {
    e.preventDefault()
    toggleSelected(session.id)
    return
  }
  if (e.shiftKey) {
    e.preventDefault()
    selectRangeTo(session.id)
    return
  }
  clearSelection()
  onSelectSession(session.id)
}

function onSessionContextMenu(e: MouseEvent, session: SessionState): void {
  e.preventDefault()
  e.stopPropagation()
  recentOpen.value = false
  if (!selectedSessionIds.value.has(session.id)) {
    selectedSessionIds.value = new Set([session.id])
    selectionAnchorId.value = session.id
  }
  const ids = [...selectedSessionIds.value].filter(
    (id) => state.sessions[id]?.workspaceId === session.workspaceId
  )
  if (ids.length === 0) {
    clearSelection()
    contextMenu.value = null
    return
  }
  selectedSessionIds.value = new Set(ids)
  const activeCount = ids.filter((id) => !state.sessions[id]?.archived).length
  const archivedCount = ids.length - activeCount
  const itemCount =
    (ids.length === 1 ? 1 : 0) +
    (activeCount > 0 ? 1 : 0) +
    (archivedCount > 0 ? 1 : 0) +
    1 +
    (ids.length > 1 ? 1 : 0)
  const dividerCount = 1 + (ids.length > 1 ? 1 : 0)
  const height = 8 + itemCount * 28 + dividerCount * 9
  const x = Math.min(e.clientX, window.innerWidth - CONTEXT_MENU_WIDTH - 8)
  const y = Math.min(e.clientY, window.innerHeight - height - 8)
  contextMenu.value = {
    kind: 'sessions',
    sessionIds: ids,
    x: Math.max(8, x),
    y: Math.max(8, y)
  }
}

const contextSessions = computed<SessionState[]>(() => {
  const menu = contextMenu.value
  if (!menu || menu.kind !== 'sessions') return []
  return menu.sessionIds
    .map((id) => state.sessions[id])
    .filter((s): s is SessionState => !!s)
})

const contextSessionCount = computed(() => contextSessions.value.length)
const contextActiveIds = computed(() =>
  contextSessions.value.filter((s) => !s.archived).map((s) => s.id)
)
const contextArchivedIds = computed(() =>
  contextSessions.value.filter((s) => s.archived).map((s) => s.id)
)

function withCount(label: string, count: number): string {
  return count > 1 ? `${label}（${count} 个）` : label
}

async function archiveSessions(ids: string[], archived: boolean): Promise<void> {
  await setSessionsArchived(ids, archived)
  clearSelection()
  const verb = archived ? '已归档' : '已取消归档'
  showToast(ids.length > 1 ? `${verb} ${ids.length} 个对话` : `${verb}对话`)
}

function onContextRename(): void {
  const sessions = contextSessions.value
  closeContextMenu()
  if (sessions.length !== 1) return
  startRename(sessions[0])
}

function onContextArchive(archived: boolean): void {
  const ids = archived ? [...contextActiveIds.value] : [...contextArchivedIds.value]
  closeContextMenu()
  if (ids.length > 0) void archiveSessions(ids, archived)
}

async function deleteSessionsAndClear(ids: string[]): Promise<void> {
  await deleteSessions(ids)
  clearSelection()
  showToast(`已删除 ${ids.length} 个对话`)
}

function onContextDelete(): void {
  const sessions = contextSessions.value
  closeContextMenu()
  if (sessions.length === 0) return
  if (sessions.length === 1) {
    void onDeleteSession(sessions[0].id, sessions[0].title)
    return
  }
  const running = sessions.filter((s) => s.running).length
  const runningHint = running > 0 ? `\n其中 ${running} 个正在执行，将被中断。` : ''
  const ok = window.confirm(
    `删除 ${sessions.length} 个对话？\n选中对话的本地记录将被删除，且无法恢复。${runningHint}`
  )
  if (!ok) return
  void deleteSessionsAndClear(sessions.map((s) => s.id))
}

function onContextCancelSelection(): void {
  closeContextMenu()
  clearSelection()
}

watch(
  () => state.searchQuery,
  () => clearSelection()
)

/* 拖拽排序：项目（工作区）与会话各自在同一层级内上下拖动 */
type DragKind = 'workspace' | 'session'

const dragKind = ref<DragKind | null>(null)
const draggingWorkspaceId = ref<string | null>(null)
const draggingSessionId = ref<string | null>(null)
const draggingSessionWorkspaceId = ref<string | null>(null)
const dropWorkspace = ref<{ id: string; position: 'before' | 'after' } | null>(null)
const dropSession = ref<{ id: string; position: 'before' | 'after' } | null>(null)

function resetDrag(): void {
  dragKind.value = null
  draggingWorkspaceId.value = null
  draggingSessionId.value = null
  draggingSessionWorkspaceId.value = null
  dropWorkspace.value = null
  dropSession.value = null
}

function moveId(
  ids: string[],
  dragId: string,
  targetId: string,
  position: 'before' | 'after'
): string[] {
  const without = ids.filter((id) => id !== dragId)
  const targetIdx = without.indexOf(targetId)
  if (targetIdx < 0) return ids
  without.splice(position === 'before' ? targetIdx : targetIdx + 1, 0, dragId)
  return without
}

function dropPosition(e: DragEvent, el: Element): 'before' | 'after' {
  const rect = el.getBoundingClientRect()
  return e.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
}

function onWorkspaceDragStart(e: DragEvent, ws: Workspace): void {
  if (e.target instanceof Element && e.target.closest('button')) {
    e.preventDefault()
    return
  }
  dragKind.value = 'workspace'
  draggingWorkspaceId.value = ws.id
  dropWorkspace.value = null
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('text/plain', ws.id)
  }
}

function onWorkspaceDragOver(e: DragEvent, ws: Workspace): void {
  if (dragKind.value !== 'workspace' || draggingWorkspaceId.value === ws.id) return
  e.preventDefault()
  const wrapper = e.currentTarget as HTMLElement
  const header = wrapper.querySelector('.ws-header') ?? wrapper
  dropWorkspace.value = { id: ws.id, position: dropPosition(e, header) }
}

function onWorkspaceDrop(e: DragEvent, ws: Workspace): void {
  if (dragKind.value !== 'workspace') return
  e.preventDefault()
  const dragId = draggingWorkspaceId.value
  const target = dropWorkspace.value
  resetDrag()
  if (!dragId || !target) return
  const ids = state.workspaces.map((w) => w.id)
  const next = moveId(ids, dragId, ws.id, target.position)
  if (next.join('|') !== ids.join('|')) void reorderWorkspaces(next)
}

function onSessionDragStart(e: DragEvent, session: SessionState): void {
  if (e.target instanceof Element && e.target.closest('button, input')) {
    e.preventDefault()
    return
  }
  if (selectedSessionIds.value.size > 1) {
    e.preventDefault()
    return
  }
  e.stopPropagation()
  dragKind.value = 'session'
  draggingSessionId.value = session.id
  draggingSessionWorkspaceId.value = session.workspaceId
  dropSession.value = null
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('text/plain', session.id)
  }
}

function onSessionDragOver(e: DragEvent, session: SessionState): void {
  if (
    dragKind.value !== 'session' ||
    draggingSessionWorkspaceId.value !== session.workspaceId ||
    draggingSessionId.value === session.id
  ) {
    return
  }
  e.preventDefault()
  e.stopPropagation()
  const el = e.currentTarget as HTMLElement
  dropSession.value = { id: session.id, position: dropPosition(e, el) }
}

function onSessionDrop(e: DragEvent, session: SessionState): void {
  if (
    dragKind.value !== 'session' ||
    draggingSessionWorkspaceId.value !== session.workspaceId
  ) {
    return
  }
  e.preventDefault()
  e.stopPropagation()
  const dragId = draggingSessionId.value
  const target = dropSession.value
  resetDrag()
  if (!dragId || !target) return
  const ids = sessionsOfWorkspace(session.workspaceId).map((s) => s.id)
  const next = moveId(ids, dragId, session.id, target.position)
  if (next.join('|') !== ids.join('|')) void reorderSessions(session.workspaceId, next)
}
</script>

<template>
  <aside class="sidebar">
    <div class="titlebar">
      <button
        class="notify-btn"
        :class="{ on: state.notifyEnabled }"
        :title="state.notifyEnabled ? '桌面通知：已开启（任务完成或等待你处理时提醒，点击关闭）' : '桌面通知：已关闭（点击开启）'"
        :aria-pressed="state.notifyEnabled"
        aria-label="切换桌面通知"
        @click="setNotifyEnabled(!state.notifyEnabled)"
      >
        <Bell v-if="state.notifyEnabled" :size="13" />
        <BellOff v-else :size="13" />
      </button>
      <button
        class="provider-btn"
        :class="{ on: !!currentProviderName }"
        :title="currentProviderName ? `当前 Claude 中转站：${currentProviderName}` : '配置 Claude 中转站'"
        aria-label="配置 Claude 中转站"
        @click="openProviderDialog"
      >
        <Server :size="13" :stroke-width="1.9" />
        <span class="provider-dot"></span>
      </button>
      <ThemeToggle />
    </div>

    <button class="new-session-btn" @click="onQuickNewSession">
      <Plus :size="20" :stroke-width="2.7" class="new-session-plus" />
      <span class="new-session-text">新建会话</span>
    </button>

    <div class="search-area">
      <div class="search-box">
        <Search :size="14" :stroke-width="1.9" class="search-icon" />
        <input
          v-model="state.searchQuery"
          class="search-input"
          type="text"
          placeholder="搜索会话"
          spellcheck="false"
          aria-label="搜索会话"
        />
        <button
          v-if="state.searchQuery"
          class="search-clear"
          title="清空搜索"
          @click="state.searchQuery = ''"
        >
          <X :size="12" />
        </button>
      </div>
    </div>

    <div class="archive-block">
      <button class="archive-row" @click="state.archivedOpen = !state.archivedOpen">
        <Archive :size="14" :stroke-width="1.8" class="archive-icon" />
        <span class="archive-label">已归档</span>
        <span class="archive-count">{{ archivedCount }}</span>
        <ChevronDown v-if="state.archivedOpen" :size="12" class="archive-chev" />
        <ChevronRight v-else :size="12" class="archive-chev" />
      </button>

      <div v-if="state.archivedOpen" class="archived-list">
        <div
          v-if="archivedWorkspaces.length === 0 && archivedList.length === 0"
          class="session-empty"
        >
          暂无已归档内容
        </div>
        <div
          v-for="ws in archivedWorkspaces"
          :key="ws.id"
          class="session-item archived-ws-item"
          :title="`${ws.path}（${workspaceSessionCount(ws)} 个对话）`"
        >
          <Folder :size="14" :stroke-width="1.8" class="folder-icon" />
          <span class="session-title">{{ ws.name }}</span>
          <span class="archived-ws-count">{{ workspaceSessionCount(ws) }}</span>
          <div class="session-actions">
            <button
              class="icon-btn"
              title="取消归档项目"
              @click.stop="onUnarchiveWorkspace(ws)"
            >
              <ArchiveRestore :size="11" />
            </button>
            <button
              class="icon-btn danger"
              title="删除项目"
              @click.stop="onRemoveWorkspace(ws)"
            >
              <X :size="11" />
            </button>
          </div>
        </div>
        <div
          v-for="session in archivedList"
          :key="session.id"
          class="session-item"
          :class="{
            active: state.activeSessionId === session.id,
            selected: isSelected(session.id),
            editing: editingSessionId === session.id
          }"
          :title="`${workspaceName(session.workspaceId)} / ${session.title}`"
          @click="onSessionClick($event, session)"
          @contextmenu="onSessionContextMenu($event, session)"
        >
          <input
            v-if="editingSessionId === session.id"
            :ref="setRenameInput"
            v-model="editingTitle"
            class="session-title-input"
            type="text"
            maxlength="100"
            spellcheck="false"
            aria-label="重命名会话"
            @click.stop
            @mousedown.stop
            @blur="commitRename(session.id)"
            @keydown.enter.prevent="commitRename(session.id)"
            @keydown.esc.prevent.stop="cancelRename"
          />
          <span v-else class="session-title" @dblclick.stop="startRename(session)">{{
            session.title
          }}</span>
          <span v-if="state.unread[session.id]" class="unread-dot" title="有新回复"></span>
          <span v-if="session.running" class="running-spinner-wrap" title="正在执行" @click.stop>
            <Loader2 :size="12" :stroke-width="2.4" class="running-spinner" />
          </span>
          <span class="session-time">{{ formatRelativeTime(session.updatedAt, now) }}</span>
          <div class="session-actions">
            <button
              class="icon-btn"
              title="取消归档"
              @click.stop="setSessionArchived(session.id, false)"
            >
              <ArchiveRestore :size="11" />
            </button>
            <button
              class="icon-btn danger"
              title="删除对话"
              @click.stop="onDeleteSession(session.id, session.title)"
            >
              <X :size="11" />
            </button>
          </div>
        </div>
      </div>
    </div>

    <div ref="projectSection" class="section-row">
      <span class="section-label">项目</span>
      <button
        class="icon-btn add-ws"
        :class="{ active: recentOpen }"
        title="添加工作区"
        @click="onAddWorkspace"
      >
        <Plus :size="13" />
      </button>

      <div v-if="recentOpen" class="recent-menu">
        <div class="recent-title">最近添加的项目</div>
        <div
          v-for="item in recentList"
          :key="item.path"
          class="recent-item"
          :title="item.path"
        >
          <button class="recent-main" @click="onPickRecent(item)">
            <Folder :size="14" :stroke-width="1.8" class="recent-icon" />
            <span class="recent-text">
              <span class="recent-name">{{ item.name }}</span>
              <span class="recent-path">{{ item.path }}</span>
            </span>
            <span v-if="isWorkspaceAdded(item)" class="recent-tag">已添加</span>
            <span v-else class="recent-time">{{ formatRelativeTime(item.lastUsedAt, now) }}</span>
          </button>
          <button
            class="icon-btn danger recent-del"
            title="从最近列表中移除"
            @click.stop="onRemoveRecent(item)"
          >
            <Trash2 :size="11" />
          </button>
        </div>
        <div v-if="recentList.length > 0" class="recent-divider"></div>
        <button class="recent-item browse" @click="onBrowseWorkspace">
          <FolderOpen :size="14" :stroke-width="1.8" class="recent-icon" />
          <span class="recent-name">选择其他文件夹…</span>
        </button>
      </div>
    </div>

    <div class="ws-scroll">
      <div v-if="activeWorkspaces.length === 0 && !query" class="empty-hint">
        <template v-if="state.workspaces.length === 0">
          <p>还没有工作区。<br />添加一个本地文件夹，开始使用 Claude。</p>
          <button class="empty-add-btn" @click="onAddWorkspace">
            <Plus :size="14" />
            <span>添加工作区</span>
          </button>
        </template>
        <p v-else>所有项目已归档，可在上方「已归档」中展开并恢复。</p>
      </div>

      <div
        v-else-if="visibleWorkspaces.length === 0 && archivedWorkspaces.length === 0 && archivedList.length === 0"
        class="empty-hint"
      >
        <p>没有找到匹配的会话。</p>
      </div>

      <div
        v-for="ws in visibleWorkspaces"
        :key="ws.id"
        class="workspace"
        :class="{
          'drag-source': dragKind === 'workspace' && draggingWorkspaceId === ws.id,
          'drop-before':
            dragKind === 'workspace' && dropWorkspace?.id === ws.id && dropWorkspace.position === 'before',
          'drop-after':
            dragKind === 'workspace' && dropWorkspace?.id === ws.id && dropWorkspace.position === 'after'
        }"
        @dragover="onWorkspaceDragOver($event, ws)"
        @drop="onWorkspaceDrop($event, ws)"
      >
        <div
          class="ws-header"
          :title="ws.path"
          :draggable="true"
          @dragstart="onWorkspaceDragStart($event, ws)"
          @dragend="resetDrag"
          @contextmenu="onWorkspaceContextMenu($event, ws)"
        >
          <button class="chev" @click="toggleCollapse(ws.id)">
            <ChevronDown v-if="!isCollapsed(ws.id)" :size="13" />
            <ChevronRight v-else :size="13" />
          </button>
          <FolderOpen v-if="!isCollapsed(ws.id)" :size="14" :stroke-width="1.8" class="folder-icon" />
          <Folder v-else :size="14" :stroke-width="1.8" class="folder-icon" />
          <div class="ws-name">{{ ws.name }}</div>
          <div class="ws-actions">
            <button class="icon-btn" title="新建对话" @click.stop="onNewSession(ws.id)">
              <Plus :size="12" />
            </button>
          </div>
          <span
            v-if="runningCount(ws) > 0"
            class="ws-running"
            :title="`${runningCount(ws)} 个对话正在执行`"
          >
            <Loader2 :size="12" :stroke-width="2.4" class="running-spinner" />
            <span>{{ runningCount(ws) }}</span>
          </span>
          <span class="ws-count">{{ visibleSessionsOf(ws).length }}</span>
        </div>

        <div v-if="!isCollapsed(ws.id) || query" class="session-list">
          <div v-if="visibleSessionsOf(ws).length === 0" class="session-empty">
            {{ query ? '没有匹配的会话' : '暂无对话，点击 + 新建' }}
          </div>
          <div
            v-for="session in shownSessions(ws)"
            :key="session.id"
            class="session-item"
            :class="{
              active: state.activeSessionId === session.id,
              selected: isSelected(session.id),
              running: session.running,
              editing: editingSessionId === session.id,
              'drag-source': dragKind === 'session' && draggingSessionId === session.id,
              'drop-before':
                dragKind === 'session' && dropSession?.id === session.id && dropSession.position === 'before',
              'drop-after':
                dragKind === 'session' && dropSession?.id === session.id && dropSession.position === 'after'
            }"
            :draggable="true"
            @click="onSessionClick($event, session)"
            @contextmenu="onSessionContextMenu($event, session)"
            @dragstart="onSessionDragStart($event, session)"
            @dragover="onSessionDragOver($event, session)"
            @drop="onSessionDrop($event, session)"
            @dragend="resetDrag"
          >
            <input
              v-if="editingSessionId === session.id"
              :ref="setRenameInput"
              v-model="editingTitle"
              class="session-title-input"
              type="text"
              maxlength="100"
              spellcheck="false"
              aria-label="重命名会话"
              @click.stop
              @mousedown.stop
              @blur="commitRename(session.id)"
              @keydown.enter.prevent="commitRename(session.id)"
              @keydown.esc.prevent.stop="cancelRename"
            />
            <span v-else class="session-title" @dblclick.stop="startRename(session)">{{
              session.title
            }}</span>
            <span
              v-if="sessionPendingInput(session.id) === 'question'"
              class="pending-input"
              title="等待你的回答"
              @click.stop
            >
              <MessageCircleQuestionMark :size="13" :stroke-width="2.2" />
            </span>
            <span
              v-else-if="sessionPendingInput(session.id) === 'permission'"
              class="pending-input"
              title="等待你的确认"
              @click.stop
            >
              <ShieldAlert :size="13" :stroke-width="2.2" />
            </span>
            <span v-else-if="session.running" class="running-spinner-wrap" title="正在执行" @click.stop>
              <Loader2 :size="13" :stroke-width="2.4" class="running-spinner" />
            </span>
            <span v-else-if="state.unread[session.id]" class="unread-dot" title="有新回复"></span>
            <span class="session-time">{{ formatRelativeTime(session.updatedAt, now) }}</span>
            <div class="session-actions">
              <button class="icon-btn" title="归档" @click.stop="onArchive(session)">
                <Archive :size="11" />
              </button>
              <button
                class="icon-btn danger"
                title="删除对话"
                @click.stop="onDeleteSession(session.id, session.title)"
              >
                <X :size="11" />
              </button>
            </div>
          </div>

          <button
            v-if="moreCount(ws) > 0"
            class="show-more"
            @click="state.expandedWorkspaces[ws.id] = true"
          >
            显示其余 {{ moreCount(ws) }} 个
          </button>
          <button
            v-else-if="!query && isExpanded(ws.id) && sessionsOfWorkspace(ws.id).length > MAX_VISIBLE"
            class="show-more"
            @click="state.expandedWorkspaces[ws.id] = false"
          >
            收起
          </button>
        </div>
      </div>
    </div>

    <div
      v-if="contextMenu"
      class="context-menu"
      :style="{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }"
      @mousedown.stop
      @contextmenu.prevent
    >
      <template v-if="contextMenu.kind === 'workspace'">
        <button class="context-item" @click="onContextOpenFolder">
          <FolderOpen :size="13" :stroke-width="1.8" />
          <span>打开所在文件夹</span>
        </button>
        <button class="context-item" @click="onContextCopyPath">
          <Copy :size="13" :stroke-width="1.8" />
          <span>复制项目全路径</span>
        </button>
        <button class="context-item" @click="onContextArchiveWorkspace">
          <ArchiveRestore v-if="contextWorkspaceArchived" :size="13" :stroke-width="1.8" />
          <Archive v-else :size="13" :stroke-width="1.8" />
          <span>{{ contextWorkspaceArchived ? '取消归档' : '归档' }}</span>
        </button>
        <div class="context-divider"></div>
        <button class="context-item danger" @click="onContextRemoveWorkspace">
          <Trash2 :size="13" :stroke-width="1.8" />
          <span>删除</span>
        </button>
      </template>
      <template v-else>
        <button
          v-if="contextSessionCount === 1"
          class="context-item"
          @click="onContextRename"
        >
          <Pencil :size="13" :stroke-width="1.8" />
          <span>重命名</span>
        </button>
        <button
          v-if="contextActiveIds.length > 0"
          class="context-item"
          @click="onContextArchive(true)"
        >
          <Archive :size="13" :stroke-width="1.8" />
          <span>{{ withCount('归档', contextActiveIds.length) }}</span>
        </button>
        <button
          v-if="contextArchivedIds.length > 0"
          class="context-item"
          @click="onContextArchive(false)"
        >
          <ArchiveRestore :size="13" :stroke-width="1.8" />
          <span>{{ withCount('取消归档', contextArchivedIds.length) }}</span>
        </button>
        <div class="context-divider"></div>
        <button class="context-item danger" @click="onContextDelete">
          <Trash2 :size="13" :stroke-width="1.8" />
          <span>{{ withCount('删除', contextSessionCount) }}</span>
        </button>
        <template v-if="contextSessionCount > 1">
          <div class="context-divider"></div>
          <button class="context-item" @click="onContextCancelSelection">
            <X :size="13" :stroke-width="1.8" />
            <span>取消选择</span>
          </button>
        </template>
      </template>
    </div>

    <div class="sidebar-footer">
      <div class="usage-stats">
        <div v-for="row in usageRows" :key="row.key" class="usage-row" :title="row.tip">
          <span class="usage-label">{{ row.label }}</span>
          <div class="usage-bar">
            <div class="usage-fill" :style="{ width: `${row.pct}%` }"></div>
          </div>
          <div class="usage-meta">
            <span class="usage-cost">{{ row.cost }}</span>
            <span class="usage-tokens">{{ row.tokens }}</span>
          </div>
        </div>
      </div>
      <div
        class="cli-status"
        :class="{ missing: !state.claudePath }"
        :title="state.claudePath ?? '未找到 claude CLI'"
      >
        <span class="status-dot"></span>
        <span v-if="state.claudePath">Claude CLI 就绪</span>
        <span v-else>未找到 claude CLI</span>
      </div>
    </div>
  </aside>
</template>

<style scoped>
.sidebar {
  width: 272px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg);
  border-right: 1px solid var(--border);
  min-height: 0;
  position: relative;
  z-index: 5;
}

.titlebar {
  height: 38px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 2px;
  padding: 0 7px;
  -webkit-app-region: drag;
  user-select: none;
}

.titlebar :deep(.theme-toggle) {
  -webkit-app-region: no-drag;
}

.notify-btn {
  width: 24px;
  height: 24px;
  border-radius: 7px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  -webkit-app-region: no-drag;
  transition: background 0.12s, color 0.12s;
}

.notify-btn:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.notify-btn.on {
  color: var(--accent);
}

/* 新建会话 */
.new-session-btn {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 10px 2px 10px;
  margin: 0;
  height: 35px;
  flex-shrink: 0;
  color: var(--brand-ink);
  text-align: left;
  border-radius: 10px;
}

.new-session-plus {
  color: var(--accent);
  flex-shrink: 0;
  transition: transform 0.15s ease, color 0.15s ease;
}

.new-session-text {
  font-size: 14.5px;
  font-weight: 600;
  letter-spacing: 0.01em;
  color: var(--brand-ink);
}

.new-session-btn:hover .new-session-plus {
  color: var(--accent-hover);
  transform: rotate(90deg);
}

/* 搜索 */
.search-area {
  position: relative;
  height: 30px;
  margin: 0 0 1px;
  padding: 0 10px 0 13px;
  display: flex;
  align-items: center;
  flex-shrink: 0;
}

.search-box {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1;
  min-width: 0;
  height: 27px;
}

.search-icon {
  color: var(--text-muted);
  flex-shrink: 0;
}

.search-input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  font-size: 13px;
  color: var(--text);
  padding: 0;
}

.search-input::placeholder {
  color: var(--text-muted);
  opacity: 0.85;
}

.search-clear {
  width: 18px;
  height: 18px;
  border-radius: 5px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  flex-shrink: 0;
}

.search-clear:hover {
  background: var(--bg-hover);
  color: var(--text);
}

/* 已归档 */
.archive-block {
  flex-shrink: 0;
  padding-bottom: 0;
}

.archive-row {
  display: flex;
  align-items: center;
  gap: 8px;
  width: calc(100% - 12px);
  height: 30px;
  margin: 0 6px;
  padding: 0 5px 0 6px;
  border-radius: 7px;
  text-align: left;
  transition: background 0.12s;
}

.archive-row:hover {
  background: var(--bg-hover);
}

.archive-icon {
  color: var(--text-muted);
  flex-shrink: 0;
}

.archive-label {
  flex: 1;
  font-size: 13.5px;
  font-weight: 500;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.archive-count {
  font-size: 12px;
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}

.archive-chev {
  color: var(--text-faint);
  flex-shrink: 0;
}

.archived-list {
  padding-bottom: 1px;
}

.session-item.archived-ws-item {
  margin-left: 6px;
  padding-left: 6px;
}

.archived-ws-count {
  flex-shrink: 0;
  font-size: 11.5px;
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
}

.archived-ws-item:hover .archived-ws-count {
  display: none;
}

/* 项目 */
.section-row {
  position: relative;
  display: flex;
  align-items: center;
  padding: 12px 6px 3px 13px;
  flex-shrink: 0;
}

.add-ws.active {
  background: var(--bg-active);
  color: var(--text);
}

.recent-menu {
  position: absolute;
  top: calc(100% + 2px);
  right: 6px;
  z-index: 30;
  width: 248px;
  max-height: 320px;
  overflow-y: auto;
  padding: 6px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  border-radius: 11px;
  box-shadow: var(--shadow-pop);
}

.recent-title {
  padding: 3px 6px 5px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.03em;
  color: var(--text-muted);
  user-select: none;
}

.recent-item {
  width: 100%;
  display: flex;
  align-items: center;
  border-radius: 7px;
  text-align: left;
  transition: background 0.1s;
}

.recent-item:hover {
  background: var(--bg-hover);
}

.recent-item.browse {
  gap: 8px;
  padding: 6px 7px;
}

.recent-icon {
  color: var(--folder);
  flex-shrink: 0;
}

.recent-item.browse .recent-icon {
  color: var(--text-muted);
}

.recent-main {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 4px 6px 7px;
  text-align: left;
}

.recent-text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.recent-del {
  margin-right: 4px;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.1s, background 0.12s, color 0.12s;
}

.recent-item:hover .recent-del,
.recent-item:focus-within .recent-del {
  opacity: 1;
  pointer-events: auto;
}

.recent-name {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.recent-path {
  font-size: 10.5px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.recent-tag {
  flex-shrink: 0;
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 5px;
  background: var(--accent-soft);
  color: var(--accent-strong);
}

.recent-time {
  flex-shrink: 0;
  font-size: 10.5px;
  color: var(--text-faint);
  white-space: nowrap;
}

.recent-divider {
  height: 1px;
  margin: 4px 2px;
  background: var(--border);
}

.section-label {
  flex: 1;
  font-size: 12px;
  font-weight: 500;
  letter-spacing: 0.04em;
  color: var(--text-muted);
  user-select: none;
}

.add-ws {
  width: 20px;
  height: 20px;
}

.ws-scroll {
  flex: 1;
  overflow-y: auto;
  padding: 0 0 6px;
  min-height: 0;
}

.empty-hint {
  padding: 9px 13px;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--text-muted);
}

.empty-hint p {
  margin: 0 0 10px;
}

.empty-add-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 27px;
  padding: 0 9px;
  border-radius: 7px;
  border: 1px dashed var(--border-strong);
  color: var(--text-secondary);
  font-size: 12px;
  transition: background 0.12s, color 0.12s, border-color 0.12s;
}

.empty-add-btn:hover {
  background: var(--bg-hover);
  color: var(--text);
  border-color: var(--border-hover);
}

.workspace {
  position: relative;
  margin-bottom: 6px;
}

.workspace.drag-source {
  opacity: 0.45;
}

.workspace.drop-before::before,
.workspace.drop-after::after {
  content: '';
  position: absolute;
  left: 8px;
  right: 8px;
  height: 2px;
  border-radius: 2px;
  background: var(--accent);
  z-index: 2;
  pointer-events: none;
}

/* 指示线画在条目内侧，避免第一个项目被滚动容器顶部裁掉 */
.workspace.drop-before::before {
  top: 0;
}

.workspace.drop-after::after {
  bottom: 0;
}

.ws-header {
  display: flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  margin: 0 6px;
  padding: 0 4px;
  border-radius: 7px;
  transition: background 0.12s;
}

.ws-header:hover {
  background: var(--bg-hover);
}

.chev {
  width: 16px;
  height: 20px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-faint);
  flex-shrink: 0;
  border-radius: 5px;
}

.chev:hover {
  color: var(--text);
}

.folder-icon {
  color: var(--folder);
  flex-shrink: 0;
}

.ws-name {
  flex: 1;
  min-width: 0;
  margin-left: 1px;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text);
  letter-spacing: -0.005em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.ws-count {
  font-size: 12px;
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
  padding-right: 2px;
  flex-shrink: 0;
}

.ws-running {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 18px;
  padding: 0 6px 0 4px;
  border-radius: 999px;
  background: var(--accent-soft);
  border: 1px solid var(--accent-border);
  color: var(--accent-strong);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}

.ws-header:hover .ws-running {
  margin-right: 2px;
}

.ws-running .running-spinner {
  flex-shrink: 0;
}

.ws-actions {
  display: none;
  align-items: center;
  gap: 1px;
  flex-shrink: 0;
}

.ws-header:hover .ws-actions {
  display: inline-flex;
}

.ws-header:hover .ws-count {
  display: none;
}

.icon-btn {
  width: 20px;
  height: 20px;
  border-radius: 5px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  transition: background 0.12s, color 0.12s;
  flex-shrink: 0;
}

.icon-btn:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.icon-btn.danger:hover {
  color: var(--danger);
}

/* 会话列表 */
.session-list {
  display: flex;
  flex-direction: column;
}

.session-empty {
  font-size: 12px;
  color: var(--text-muted);
  padding: 2px 6px 3px 30px;
}

.session-item {
  position: relative;
  display: flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  margin: 0 6px 0 22px;
  padding: 0 5px 0 8px;
  border-radius: 6px;
  cursor: pointer;
  color: var(--text-secondary);
  font-size: 13px;
  min-width: 0;
  user-select: none;
  transition: background 0.1s;
}

.session-item:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.session-item.active {
  background: var(--bg-active);
  color: var(--text);
  font-weight: 500;
}

.session-item.selected,
.session-item.selected:hover {
  background: var(--accent-soft);
  color: var(--text);
  box-shadow: inset 2px 0 0 var(--accent);
}

.session-item.running {
  color: var(--text);
}

.session-item.drag-source {
  opacity: 0.45;
}

.session-item.drop-before::before,
.session-item.drop-after::after {
  content: '';
  position: absolute;
  left: 2px;
  right: 4px;
  height: 2px;
  border-radius: 2px;
  background: var(--accent);
  pointer-events: none;
}

.session-item.drop-before::before {
  top: 0;
}

.session-item.drop-after::after {
  bottom: 0;
}

.running-spinner-wrap {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  flex-shrink: 0;
  color: var(--accent);
}

.running-spinner-wrap .running-spinner {
  animation: sidebar-spin 0.9s linear infinite;
}

.unread-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
  flex-shrink: 0;
  margin: 0 2px;
}

.pending-input {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  flex-shrink: 0;
  color: #d97706;
  animation: pending-input-pulse 1.6s ease-in-out infinite;
}

@keyframes pending-input-pulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.45;
  }
}

.session-title {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.session-title-input {
  flex: 1;
  min-width: 0;
  height: 21px;
  padding: 0 4px;
  border: 1px solid var(--accent);
  border-radius: 4px;
  outline: none;
  background: var(--bg-elevated);
  color: var(--text);
  font-family: inherit;
  font-size: 12.5px;
  user-select: text;
}

.session-item.editing .session-actions,
.session-item.editing .session-time {
  display: none;
}

.session-time {
  flex-shrink: 0;
  font-size: 11.5px;
  font-weight: 400;
  color: var(--text-faint);
  white-space: nowrap;
  letter-spacing: 0.01em;
}

.session-item:hover .session-time {
  display: none;
}

.session-actions {
  display: none;
  align-items: center;
  gap: 1px;
  flex-shrink: 0;
}

.session-item:hover .session-actions {
  display: inline-flex;
}

.ws-running .running-spinner {
  color: var(--accent);
  animation: sidebar-spin 0.9s linear infinite;
}

@keyframes sidebar-spin {
  to {
    transform: rotate(360deg);
  }
}

.show-more {
  align-self: flex-start;
  height: 26px;
  padding: 0 6px 0 30px;
  font-size: 13px;
  color: var(--text-muted);
  transition: color 0.12s;
}

.show-more:hover {
  color: var(--text);
}

/* 工作区 / 会话右键菜单 */
.context-menu {
  position: fixed;
  z-index: 100;
  min-width: 156px;
  padding: 4px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  border-radius: 9px;
  box-shadow: var(--shadow-pop);
  user-select: none;
}

.context-divider {
  height: 1px;
  margin: 4px 4px;
  background: var(--border);
}

.context-item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  height: 28px;
  padding: 0 8px;
  border-radius: 6px;
  font-size: 12.5px;
  color: var(--text);
  text-align: left;
  transition: background 0.1s;
}

.context-item:hover {
  background: var(--bg-hover);
}

.context-item.danger {
  color: var(--danger);
}

.context-item.danger:hover {
  background: var(--danger-soft);
}

/* 底部状态 */
.sidebar-footer {
  flex-shrink: 0;
  padding: 0 13px 8px;
}

.provider-btn {
  position: relative;
  width: 24px;
  height: 24px;
  border-radius: 7px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  -webkit-app-region: no-drag;
  transition: background 0.12s, color 0.12s;
}

.provider-btn:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.provider-btn.on {
  color: var(--accent);
}

.provider-dot {
  position: absolute;
  right: 3px;
  bottom: 3px;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--text-faint);
  box-shadow: 0 0 0 1.5px var(--bg);
}

.provider-btn.on .provider-dot {
  background: var(--accent);
}

/* 花费 / token 统计 */
.usage-stats {
  border-top: 1px solid var(--border);
  border-bottom: 1px solid var(--border);
  padding: 5px 0 4px;
  margin-bottom: 7px;
}

.usage-row {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 28px;
}

.usage-label {
  flex-shrink: 0;
  font-size: 12.5px;
  color: var(--text-muted);
  letter-spacing: 0.01em;
}

.usage-bar {
  flex: 1;
  min-width: 28px;
  height: 6px;
  border-radius: 999px;
  background: var(--bg-active);
  overflow: hidden;
}

.usage-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--accent);
  transition: width 0.3s ease;
}

.usage-meta {
  flex-shrink: 0;
  display: inline-flex;
  align-items: baseline;
  gap: 5px;
  white-space: nowrap;
}

.usage-cost {
  font-size: 12px;
  font-weight: 600;
  color: var(--text);
  font-variant-numeric: tabular-nums;
}

.usage-tokens {
  font-size: 10.5px;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}

.cli-status {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  color: var(--text-faint);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--success);
  flex-shrink: 0;
}

.cli-status.missing {
  color: var(--danger);
}

.cli-status.missing .status-dot {
  background: var(--danger);
}
</style>
