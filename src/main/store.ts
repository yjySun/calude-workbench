import fs from 'node:fs'
import path from 'node:path'
import type { ChatMessage, PersistedIndex, SessionMeta, Workspace } from '@shared/types'

/**
 * 极简 JSON 文件存储：
 * - userData/index.json 保存工作区与会话元数据
 * - userData/sessions/<id>.json 保存每个会话的完整消息列表
 */
export class Store {
  private readonly dir: string
  private readonly sessionsDir: string
  private index: PersistedIndex

  constructor(userDataDir: string) {
    this.dir = userDataDir
    this.sessionsDir = path.join(userDataDir, 'sessions')
    fs.mkdirSync(this.sessionsDir, { recursive: true })
    this.index = this.readIndex()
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
      return {
        workspaces: Array.isArray(parsed.workspaces) ? parsed.workspaces : [],
        sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
        lastActiveSessionId: parsed.lastActiveSessionId
      }
    } catch {
      return { workspaces: [], sessions: [] }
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
    this.index.workspaces.push(workspace)
    this.writeIndex()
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
    this.index.sessions.push(meta)
    this.writeIndex()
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
}

function atomicWrite(file: string, content: string): void {
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, content, 'utf8')
  fs.renameSync(tmp, file)
}
