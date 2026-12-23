import fs from 'node:fs'
import path from 'node:path'
import type {
  ChatMessage,
  PersistedIndex,
  RecentWorkspace,
  SessionMeta,
  UsageEntry,
  Workspace
} from '@shared/types'

const USAGE_RETENTION_MS = 90 * 86_400_000
const MAX_RECENT_WORKSPACES = 10

/**
 * 极简 JSON 文件存储：
 * - userData/index.json 保存工作区与会话元数据
 * - userData/sessions/<id>.json 保存每个会话的完整消息列表
 * - userData/usage.json 保存每轮花费与 token 用量流水（用于今天/本周统计）
 */
export class Store {
  private readonly dir: string
  private readonly sessionsDir: string
  private index: PersistedIndex
  private usageEntries: UsageEntry[]

  constructor(userDataDir: string) {
    this.dir = userDataDir
    this.sessionsDir = path.join(userDataDir, 'sessions')
    fs.mkdirSync(this.sessionsDir, { recursive: true })
    this.index = this.readIndex()
    if (this.index.sessionOrderVersion !== 1) this.migrateSessionOrder()
    this.usageEntries = this.readUsage()
  }

  /** 旧数据没有排序值：按最近更新顺序初始化 order，保持原有展示顺序 */
  private migrateSessionOrder(): void {
    const groups = new Map<string, SessionMeta[]>()
    for (const session of this.index.sessions) {
      const list = groups.get(session.workspaceId) ?? []
      list.push(session)
      groups.set(session.workspaceId, list)
    }
    for (const list of groups.values()) {
      list.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      list.forEach((session, idx) => {
        session.order = idx
      })
    }
    this.index.sessionOrderVersion = 1
    this.writeIndex()
  }

  private get indexPath(): string {
    return path.join(this.dir, 'index.json')
  }

  private sessionFile(id: string): string {
    return path.join(this.sessionsDir, `${id}.json`)
  }

  private readIndex(): PersistedIndex {
    try {
      const raw = fs.readFileSync(this.indexPath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersistedIndex>
      const workspaces = Array.isArray(parsed.workspaces) ? parsed.workspaces : []
      const recentWorkspaces = Array.isArray(parsed.recentWorkspaces)
        ? parsed.recentWorkspaces.filter(isRecentWorkspace)
        : workspaces.map((w) => ({ name: w.name, path: w.path, lastUsedAt: w.createdAt }))
      return {
        workspaces,
        sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
        lastActiveSessionId: parsed.lastActiveSessionId,
        lastModel: typeof parsed.lastModel === 'string' ? parsed.lastModel : undefined,
        recentWorkspaces,
        sessionOrderVersion:
          typeof parsed.sessionOrderVersion === 'number' ? parsed.sessionOrderVersion : undefined
      }
    } catch {
      return { workspaces: [], sessions: [], recentWorkspaces: [], sessionOrderVersion: 1 }
    }
  }

  private writeIndex(): void {
    atomicWrite(this.indexPath, JSON.stringify(this.index, null, 2))
  }

  getIndex(): PersistedIndex {
    return this.index
  }

  updateIndex(mutator: (index: PersistedIndex) => void): void {
    mutator(this.index)
    this.writeIndex()
  }

  addWorkspace(workspace: Workspace): void {
    // 新添加的项目排在最前面，保持按添加时间倒序
    this.index.workspaces.unshift(workspace)
    this.writeIndex()
  }

  reorderWorkspaces(orderedIds: string[]): void {
    const byId = new Map(this.index.workspaces.map((w) => [w.id, w]))
    const next: Workspace[] = []
    for (const id of orderedIds) {
      const ws = byId.get(id)
      if (ws) {
        next.push(ws)
        byId.delete(id)
      }
    }
    for (const ws of byId.values()) next.push(ws)
    this.index.workspaces = next
    this.writeIndex()
  }

  getRecentWorkspaces(): RecentWorkspace[] {
    return this.index.recentWorkspaces ?? []
  }

  recordRecentWorkspace(entry: { name: string; path: string }): void {
    const list = this.getRecentWorkspaces().filter((w) => w.path !== entry.path)
    list.unshift({ name: entry.name, path: entry.path, lastUsedAt: Date.now() })
    this.index.recentWorkspaces = list.slice(0, MAX_RECENT_WORKSPACES)
    this.writeIndex()
  }

  removeRecentWorkspace(targetPath: string): void {
    if (!targetPath) return
    this.index.recentWorkspaces = this.getRecentWorkspaces().filter((w) => w.path !== targetPath)
    this.writeIndex()
  }

  setWorkspaceArchived(workspaceId: string, archived: boolean): Workspace | undefined {
    const workspace = this.index.workspaces.find((w) => w.id === workspaceId)
    if (!workspace) return undefined
    if (archived) workspace.archived = true
    else delete workspace.archived
    this.writeIndex()
    return workspace
  }

  removeWorkspace(workspaceId: string): string[] {
    const removedSessionIds = this.index.sessions
      .filter((s) => s.workspaceId === workspaceId)
      .map((s) => s.id)
    this.index.workspaces = this.index.workspaces.filter((w) => w.id !== workspaceId)
    this.index.sessions = this.index.sessions.filter((s) => s.workspaceId !== workspaceId)
    if (this.index.lastActiveSessionId && removedSessionIds.includes(this.index.lastActiveSessionId)) {
      this.index.lastActiveSessionId = undefined
    }
    this.writeIndex()
    for (const id of removedSessionIds) this.deleteSessionMessages(id)
    return removedSessionIds
  }

  addSession(meta: SessionMeta): void {
    // 新会话排在所属工作区最前面，保持「最新对话在最上」的默认体验
    const orders = this.index.sessions
      .filter((s) => s.workspaceId === meta.workspaceId)
      .map((s) => s.order ?? 0)
    meta.order = orders.length > 0 ? Math.min(...orders) - 1 : 0
    this.index.sessions.push(meta)
    this.writeIndex()
  }

  reorderSessions(workspaceId: string, orderedIds: string[]): void {
    const workspaceSessions = this.index.sessions.filter((s) => s.workspaceId === workspaceId)
    const byId = new Map(workspaceSessions.map((s) => [s.id, s]))
    let order = 0
    const seen = new Set<string>()
    for (const id of orderedIds) {
      const session = byId.get(id)
      if (!session || seen.has(id)) continue
      session.order = order++
      seen.add(id)
    }
    for (const session of workspaceSessions) {
      if (seen.has(session.id)) continue
      session.order = order++
    }
    this.writeIndex()
  }

  /** 仅重命名，不改动 updatedAt，避免影响排序与「最近更新」判断 */
  setSessionTitle(id: string, title: string): SessionMeta | undefined {
    const meta = this.index.sessions.find((s) => s.id === id)
    if (!meta) return undefined
    meta.title = title
    this.writeIndex()
    return meta
  }

  updateSession(id: string, patch: Partial<SessionMeta>): SessionMeta | undefined {
    const meta = this.index.sessions.find((s) => s.id === id)
    if (!meta) return undefined
    Object.assign(meta, patch, { updatedAt: Date.now() })
    this.writeIndex()
    return meta
  }

  removeSession(id: string): void {
    this.index.sessions = this.index.sessions.filter((s) => s.id !== id)
    if (this.index.lastActiveSessionId === id) this.index.lastActiveSessionId = undefined
    this.writeIndex()
    this.deleteSessionMessages(id)
  }

  setLastActiveSession(id: string | undefined): void {
    this.index.lastActiveSessionId = id
    this.writeIndex()
  }

  setLastModel(model: string | undefined): void {
    if (this.index.lastModel === model) return
    this.index.lastModel = model
    this.writeIndex()
  }

  getSessionMeta(id: string): SessionMeta | undefined {
    return this.index.sessions.find((s) => s.id === id)
  }

  loadSessionMessages(id: string): ChatMessage[] {
    try {
      const raw = fs.readFileSync(this.sessionFile(id), 'utf8')
      const parsed = JSON.parse(raw) as { messages?: ChatMessage[] }
      return Array.isArray(parsed.messages) ? parsed.messages : []
    } catch {
      return []
    }
  }

  saveSessionMessages(id: string, messages: ChatMessage[]): void {
    try {
      atomicWrite(this.sessionFile(id), JSON.stringify({ messages }))
    } catch (err) {
      console.error('[store] 保存会话消息失败', err)
    }
  }

  private deleteSessionMessages(id: string): void {
    try {
      fs.rmSync(this.sessionFile(id), { force: true })
    } catch {
      // 忽略删除失败
    }
  }

  private get usagePath(): string {
    return path.join(this.dir, 'usage.json')
  }

  private readUsage(): UsageEntry[] {
    try {
      const raw = fs.readFileSync(this.usagePath, 'utf8')
      const parsed = JSON.parse(raw) as { entries?: unknown }
      if (Array.isArray(parsed.entries)) {
        return parsed.entries.filter(isUsageEntry)
      }
    } catch {
      // 文件不存在：从已有会话消息回填一次
    }
    const entries = this.backfillUsage()
    this.usageEntries = entries
    this.writeUsage()
    return entries
  }

  /** 新版本之前保存的消息：costUsd 为会话累计值，只有花费可回填 */
  private backfillUsage(): UsageEntry[] {
    const entries: UsageEntry[] = []
    for (const meta of this.index.sessions) {
      const messages = this.loadSessionMessages(meta.id)
      let prevCost = 0
      for (const message of messages) {
        if (message.role !== 'assistant') continue
        const hasCost = typeof message.costUsd === 'number'
        const hasTokens = typeof message.tokens === 'number'
        if (!hasCost && !hasTokens) continue
        let cost = hasCost ? (message.costUsd as number) : 0
        if (!hasTokens) {
          // 旧格式：换算为本轮增量
          const delta = Math.max(0, cost - prevCost)
          prevCost = Math.max(prevCost, cost)
          cost = delta
        }
        const tokens = hasTokens ? (message.tokens as number) : 0
        if (cost > 0 || tokens > 0) {
          entries.push({ t: message.createdAt || meta.createdAt, costUsd: cost, tokens })
        }
      }
    }
    return entries.sort((a, b) => a.t - b.t)
  }

  private writeUsage(): void {
    try {
      atomicWrite(this.usagePath, JSON.stringify({ entries: this.usageEntries }))
    } catch (err) {
      console.error('[store] 保存用量统计失败', err)
    }
  }

  getUsageEntries(): UsageEntry[] {
    return this.usageEntries
  }

  addUsageEntry(entry: UsageEntry): void {
    if (!isUsageEntry(entry)) return
    this.usageEntries.push(entry)
    const cutoff = Date.now() - USAGE_RETENTION_MS
    if (this.usageEntries.length > 0 && this.usageEntries[0].t < cutoff) {
      this.usageEntries = this.usageEntries.filter((e) => e.t >= cutoff)
    }
    this.writeUsage()
  }
}

function isRecentWorkspace(value: unknown): value is RecentWorkspace {
  if (!value || typeof value !== 'object') return false
  const w = value as Record<string, unknown>
  return (
    typeof w.name === 'string' &&
    typeof w.path === 'string' &&
    typeof w.lastUsedAt === 'number' &&
    Number.isFinite(w.lastUsedAt)
  )
}

function isUsageEntry(value: unknown): value is UsageEntry {
  if (!value || typeof value !== 'object') return false
  const e = value as Record<string, unknown>
  return (
    typeof e.t === 'number' &&
    typeof e.costUsd === 'number' &&
    typeof e.tokens === 'number' &&
    Number.isFinite(e.t) &&
    Number.isFinite(e.costUsd) &&
    Number.isFinite(e.tokens)
  )
}

function atomicWrite(file: string, content: string): void {
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, content, 'utf8')
  fs.renameSync(tmp, file)
}
