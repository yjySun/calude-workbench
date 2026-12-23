import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { ElectronApi } from '@shared/api'
import type { PermissionDecision, PermissionMode, QuestionAnswer } from '@shared/types'

function subscribe<T>(channel: string, callback: (payload: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, payload: T): void => callback(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const api: ElectronApi = {
  platform: process.platform,
  init: () => ipcRenderer.invoke('app:init'),
  addWorkspace: (path?: string) => ipcRenderer.invoke('workspace:add', path),
  listRecentWorkspaces: () => ipcRenderer.invoke('workspace:recent'),
  removeRecentWorkspace: (path: string) => ipcRenderer.invoke('workspace:removeRecent', path),
  reorderWorkspaces: (orderedIds: string[]) => ipcRenderer.invoke('workspace:reorder', orderedIds),
  reorderSessions: (workspaceId: string, orderedIds: string[]) =>
    ipcRenderer.invoke('session:reorder', { workspaceId, orderedIds }),
  removeWorkspace: (id: string) => ipcRenderer.invoke('workspace:remove', id),
  setWorkspaceArchived: (id: string, archived: boolean) =>
    ipcRenderer.invoke('workspace:setArchived', { workspaceId: id, archived }),
  createSession: (workspaceId: string) => ipcRenderer.invoke('session:create', workspaceId),
  deleteSession: (id: string) => ipcRenderer.invoke('session:delete', id),
  setSessionTitle: (id: string, title: string) =>
    ipcRenderer.invoke('session:setTitle', { sessionId: id, title }),
  setSessionArchived: (id: string, archived: boolean) =>
    ipcRenderer.invoke('session:setArchived', { sessionId: id, archived }),
  getSession: (id: string) => ipcRenderer.invoke('session:get', id),
  send: (
    sessionId: string,
    text: string,
    images?: import('@shared/types').ImageAttachment[],
    files?: import('@shared/types').FileAttachment[]
  ) => ipcRenderer.invoke('chat:send', { sessionId, text, images, files }),
  editAndResend: (
    sessionId: string,
    messageId: string,
    text: string,
    images?: import('@shared/types').ImageAttachment[],
    files?: import('@shared/types').FileAttachment[]
  ) => ipcRenderer.invoke('chat:edit', { sessionId, messageId, text, images, files }),
  stop: (sessionId: string) => ipcRenderer.invoke('chat:stop', sessionId),
  setModel: (sessionId: string, model: string) =>
    ipcRenderer.invoke('session:setModel', { sessionId, model }),
  setPermissionMode: (sessionId: string, mode: PermissionMode) =>
    ipcRenderer.invoke('session:setPermissionMode', { sessionId, mode }),
  setActiveSession: (sessionId: string | null) =>
    ipcRenderer.invoke('session:setActive', sessionId),
  respondPermission: (decision: PermissionDecision) =>
    ipcRenderer.invoke('permission:respond', decision),
  respondQuestion: (response: QuestionAnswer) =>
    ipcRenderer.invoke('question:respond', response),
  openExternal: (url: string) => ipcRenderer.invoke('shell:openExternal', { url }),
  revealPath: (target: string) => ipcRenderer.invoke('shell:revealPath', { path: target }),
  openPath: (target: string) => ipcRenderer.invoke('shell:openPath', { path: target }),
  copyText: (text: string) => ipcRenderer.invoke('clipboard:write', { text }),
  getPathForFile: (file: File) => {
    try {
      return webUtils.getPathForFile(file) || ''
    } catch {
      return ''
    }
  },
  importPastedFile: (name: string, data: Uint8Array) =>
    ipcRenderer.invoke('files:importPasted', { name, data }),
  getGitStatus: (workspaceId: string) => ipcRenderer.invoke('git:status', workspaceId),
  getGitChanges: (workspaceId: string) => ipcRenderer.invoke('git:changes', workspaceId),
  getGitDiff: (
    workspaceId: string,
    payload: {
      path: string
      staged: boolean
      status: import('@shared/types').GitChangeStatus
      origPath?: string
    }
  ) => ipcRenderer.invoke('git:diff', { workspaceId, ...payload }),
  stageGitPaths: (workspaceId: string, paths: string[]) =>
    ipcRenderer.invoke('git:stage', { workspaceId, paths }),
  unstageGitPaths: (workspaceId: string, paths: string[]) =>
    ipcRenderer.invoke('git:unstage', { workspaceId, paths }),
  discardGitPaths: (workspaceId: string, paths: string[]) =>
    ipcRenderer.invoke('git:discard', { workspaceId, paths }),
  checkoutBranch: (workspaceId: string, branch: string) =>
    ipcRenderer.invoke('git:checkout', { workspaceId, branch }),
  commitChanges: (workspaceId: string, push: boolean) =>
    ipcRenderer.invoke('git:commit', { workspaceId, push }),
  pullGitRemote: (workspaceId: string, scope: import('@shared/types').GitPullScope) =>
    ipcRenderer.invoke('git:pull', { workspaceId, scope }),
  getGitLog: (workspaceId: string, options?: import('@shared/types').GitLogOptions) =>
    ipcRenderer.invoke('git:log', { workspaceId, ...options }),
  getGitCommitFiles: (workspaceId: string, hash: string) =>
    ipcRenderer.invoke('git:commitFiles', { workspaceId, hash }),
  getGitCommitStats: (workspaceId: string, hash: string) =>
    ipcRenderer.invoke('git:commitStats', { workspaceId, hash }),
  getGitCommitDiff: (
    workspaceId: string,
    payload: {
      hash: string
      path: string
      status: import('@shared/types').GitChangeStatus
      origPath?: string
    }
  ) => ipcRenderer.invoke('git:commitDiff', { workspaceId, ...payload }),
  setTheme: (source: import('@shared/types').ThemeSource) =>
    ipcRenderer.invoke('app:setTheme', source),
  notify: (payload: { sessionId: string; title: string; body: string }) =>
    ipcRenderer.invoke('app:notify', payload),
  listSkills: (workspaceId: string) => ipcRenderer.invoke('skills:list', workspaceId),
  listModels: () => ipcRenderer.invoke('models:list'),
  listProviders: () => ipcRenderer.invoke('providers:list'),
  createProvider: (input: import('@shared/types').ClaudeProviderInput) =>
    ipcRenderer.invoke('providers:create', input),
  updateProvider: (id: string, input: import('@shared/types').ClaudeProviderInput) =>
    ipcRenderer.invoke('providers:update', { id, input }),
  deleteProvider: (id: string) => ipcRenderer.invoke('providers:delete', id),
  switchProvider: (id: string) => ipcRenderer.invoke('providers:switch', id),
  clearProviderSelection: () => ipcRenderer.invoke('providers:clear'),
  testProvider: (input: import('@shared/types').ClaudeProviderInput) =>
    ipcRenderer.invoke('providers:test', input),
  listFiles: (workspaceId: string) => ipcRenderer.invoke('files:list', workspaceId),
  readFile: (workspaceId: string, filePath: string) =>
    ipcRenderer.invoke('files:read', { workspaceId, path: filePath }),
  listTerminals: (workspaceId: string) => ipcRenderer.invoke('terminal:list', workspaceId),
  createTerminal: (workspaceId: string) => ipcRenderer.invoke('terminal:create', workspaceId),
  runTerminalCommand: (terminalId: string, command: string) =>
    ipcRenderer.invoke('terminal:run', { terminalId, command }),
  completeTerminalInput: (terminalId: string, input: string, cursor: number) =>
    ipcRenderer.invoke('terminal:complete', { terminalId, input, cursor }),
  sendTerminalInput: (terminalId: string, data: string) =>
    ipcRenderer.invoke('terminal:input', { terminalId, data }),
  resizeTerminal: (terminalId: string, cols: number, rows: number) =>
    ipcRenderer.invoke('terminal:resize', { terminalId, cols, rows }),
  stopTerminal: (terminalId: string) => ipcRenderer.invoke('terminal:stop', terminalId),
  closeTerminal: (terminalId: string) => ipcRenderer.invoke('terminal:close', terminalId),
  clearTerminal: (terminalId: string) => ipcRenderer.invoke('terminal:clear', terminalId),
  listTerminalScripts: (workspaceId: string) =>
    ipcRenderer.invoke('terminal:scripts', workspaceId),
  startSpeech: () => ipcRenderer.invoke('speech:start'),
  stopSpeech: () => ipcRenderer.invoke('speech:stop'),
  sendSpeechAudio: (token, pcm) => ipcRenderer.send('speech:audio', { token, pcm }),
  endSpeechAudio: (token) => ipcRenderer.send('speech:audioEnd', token),
  onSpeechEvent: (cb) => subscribe('speech:event', cb),
  onSessionState: (cb) => subscribe('session:state', cb),
  onSessionMessages: (cb) => subscribe('session:messages', cb),
  onSessionDeleted: (cb) => subscribe('session:deleted', cb),
  onWorkspaceRemoved: (cb) => subscribe('workspace:removed', cb),
  onPermissionRequest: (cb) => subscribe('permission:request', cb),
  onPermissionResolved: (cb) => subscribe('permission:resolved', cb),
  onQuestionRequest: (cb) => subscribe('question:request', cb),
  onQuestionResolved: (cb) => subscribe('question:resolved', cb),
  onUsageEntry: (cb) => subscribe('usage:entry', cb),
  onNotifyClick: (cb) => subscribe('notify:click', cb),
  onTerminalChunk: (cb) => subscribe('terminal:chunk', cb),
  onTerminalState: (cb) => subscribe('terminal:state', cb),
  onTerminalCleared: (cb) => subscribe('terminal:cleared', cb)
}

contextBridge.exposeInMainWorld('api', api)
