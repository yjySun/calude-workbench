export type PermissionMode = 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions'

export interface Workspace {
  id: string
  name: string
  path: string
  createdAt: number
}

export interface SessionMeta {
  id: string
  workspaceId: string
  title: string
  claudeSessionId?: string
  model?: string
  permissionMode: PermissionMode
  createdAt: number
  updatedAt: number
  archived?: boolean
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
}

export type Block = TextBlock | ThinkingBlock | ToolUseBlock

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  blocks: Block[]
  createdAt: number
  model?: string
  durationMs?: number
  costUsd?: number
  stopReason?: string
  isError?: boolean
  errorText?: string
}

export interface SessionState extends SessionMeta {
  running: boolean
  error?: string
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

export interface InitData {
  workspaces: Workspace[]
  sessions: SessionState[]
  claudePath: string | null
  appVersion: string
  lastActiveSessionId?: string
}

export interface PersistedIndex {
  workspaces: Workspace[]
  sessions: SessionMeta[]
  lastActiveSessionId?: string
}

export interface SessionPatch {
  sessionId: string
  state: SessionState
}

export interface MessagesUpdate {
  sessionId: string
  messages: ChatMessage[]
}

export interface PermissionDecision {
  requestId: string
  decision: 'allow' | 'allow_session' | 'deny'
  message?: string
}

export interface SendMessagePayload {
  sessionId: string
  text: string
}
