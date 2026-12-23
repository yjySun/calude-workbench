import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  Notification,
  shell,
  type BrowserWindowConstructorOptions
} from 'electron'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { query } from '@anthropic-ai/claude-agent-sdk'
import { buildClaudeEnv, SessionRuntime } from './claude'
import { claudeSpawnOptions } from './claudeSpawn'
import { ClaudeProviderManager } from './providers'
import { disposeSpeech, registerSpeechIpc } from './speech'
import { Store } from './store'
import { readTerminalScripts, TerminalManager } from './terminal'
import type {
  ClaudeProviderInput,
  FileAttachment,
  FilePreview,
  GitChange,
  GitChanges,
  GitChangeStatus,
  GitCommit,
  GitCommitFiles,
  GitCommitRef,
  GitCommitResult,
  GitCommitStats,
  GitDiffHunk,
  GitFileDiff,
  GitLog,
  GitLogOptions,
  GitLogScope,
  GitPullBranchOutcome,
  GitPullResult,
  GitPullScope,
  GitStatus,
  ImageAttachment,
  InitData,
  MessagesUpdate,
  ModelOption,
  PermissionDecision,
  PermissionMode,
  PermissionRequest,
  QuestionAnswer,
  SessionMeta,
  SessionPatch,
  SessionState,
  SlashCommandInfo,
  TerminalChunkEvent,
  TerminalClearEvent,
  TerminalPatch,
  ThemeSource,
  Workspace
} from '@shared/types'

let mainWindow: BrowserWindow | null = null
let store: Store
let providers: ClaudeProviderManager
let claudePath: string | null = null
const runtimes = new Map<string, SessionRuntime>()
const terminals = new TerminalManager({
  onChunk(terminalId, chunk) {
    send('terminal:chunk', { terminalId, chunk } satisfies TerminalChunkEvent)
  },
  onState(patch) {
    send('terminal:state', patch satisfies TerminalPatch)
  },
  onCleared(terminalId) {
    send('terminal:cleared', { terminalId } satisfies TerminalClearEvent)
  }
})
/** 持有通知引用，防止被 GC 回收导致点不开或事件丢失 */
const activeNotifications = new Set<Notification>()

function send(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload)
  }
}

function findClaudePath(): string | null {
  if (process.platform === 'win32') return findClaudePathWindows()
  const candidates: string[] = []
  if (process.env.CLAUDE_CLI_PATH) candidates.push(process.env.CLAUDE_CLI_PATH)
  const home = os.homedir()
  candidates.push(
    path.join(home, '.local', 'bin', 'claude'),
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude',
    path.join(home, '.claude', 'local', 'claude'),
    path.join(home, '.bun', 'bin', 'claude')
  )
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      if (fs.statSync(candidate).isFile()) return candidate
    } catch {
      // 继续尝试下一个
    }
  }
  try {
    const shellBin = process.env.SHELL || '/bin/zsh'
    const output = execFileSync(shellBin, ['-ilc', 'command -v claude'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore']
    })
    const found = output
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .pop()
    if (found) {
      fs.accessSync(found, fs.constants.X_OK)
      return found
    }
  } catch {
    // 忽略查找失败
  }
  return null
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!fs.statSync(candidate).isFile()) return false
    if (process.platform === 'win32') return true
    fs.accessSync(candidate, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

function findClaudePathWindows(): string | null {
  const candidates: string[] = []
  if (process.env.CLAUDE_CLI_PATH) candidates.push(process.env.CLAUDE_CLI_PATH)
  const home = os.homedir()
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming')
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
  candidates.push(
    path.join(home, '.local', 'bin', 'claude.exe'),
    path.join(home, '.claude', 'local', 'claude.exe'),
    path.join(localAppData, 'Programs', 'claude', 'claude.exe'),
    path.join(appData, 'npm', 'claude.cmd')
  )
  // PATH 扫描：优先 .exe，其次 .cmd / .bat
  const pathDirs = (process.env.PATH || process.env.Path || '')
    .split(path.delimiter)
    .map((dir) => dir.trim().replace(/^"|"$/g, ''))
    .filter(Boolean)
  for (const name of ['claude.exe', 'claude.cmd', 'claude.bat']) {
    for (const dir of pathDirs) candidates.push(path.join(dir, name))
  }
  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate
  }
  try {
    const output = execFileSync('where.exe', ['claude'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true
    })
    for (const line of output.split(/\r?\n/)) {
      const found = line.trim()
      if (found && /\.(exe|cmd|bat|com)$/i.test(found) && isExecutableFile(found)) return found
    }
  } catch {
    // 忽略查找失败
  }
  return null
}

function sessionState(meta: SessionMeta): SessionState {
  const runtime = runtimes.get(meta.id)
  return {
    ...meta,
    running: runtime?.isRunning() ?? false,
    error: runtime?.getError(),
    retry: runtime?.getRetryNotice()
  }
}

function getOrCreateRuntime(meta: SessionMeta): SessionRuntime {
  const existing = runtimes.get(meta.id)
  if (existing) return existing
  const workspace = store.getIndex().workspaces.find((w) => w.id === meta.workspaceId)
  if (!workspace) throw new Error('工作区不存在')
  if (!claudePath) throw new Error('未找到 claude CLI，请确认已安装 Claude Code 并加入 PATH')

  const messages = store.loadSessionMessages(meta.id)
  const runtime = new SessionRuntime({
    meta,
    workspacePath: workspace.path,
    messages,
    claudePath,
    callbacks: {
      onState(updatedMeta, running, error, retry) {
        const stored = store.updateSession(meta.id, {
          title: updatedMeta.title,
          claudeSessionId: updatedMeta.claudeSessionId,
          model: updatedMeta.model,
          permissionMode: updatedMeta.permissionMode,
          cumCostUsd: updatedMeta.cumCostUsd,
          cumTokens: updatedMeta.cumTokens
        })
        const merged: SessionState = {
          ...(stored ?? updatedMeta),
          running,
          error,
          retry
        }
        send('session:state', { sessionId: meta.id, state: merged } satisfies SessionPatch)
      },
      onMessages(changed) {
        send('session:messages', { sessionId: meta.id, messages: changed } satisfies MessagesUpdate)
      },
      onMessagesReplaced(messages) {
        send('session:messages', { sessionId: meta.id, messages, replace: true } satisfies MessagesUpdate)
      },
      onPersist(messagesToSave) {
        store.saveSessionMessages(meta.id, messagesToSave)
      },
      onPermissionRequest(request: PermissionRequest) {
        send('permission:request', request)
      },
      onPermissionResolved(requestId: string) {
        send('permission:resolved', { requestId })
      },
      onQuestionRequest(request) {
        send('question:request', request)
      },
      onQuestionResolved(requestId: string) {
        send('question:resolved', { requestId })
      },
      onUsage(entry) {
        store.addUsageEntry(entry)
        send('usage:entry', entry)
      }
    }
  })
  runtimes.set(meta.id, runtime)
  return runtime
}

function closeRuntime(sessionId: string): void {
  const runtime = runtimes.get(sessionId)
  if (runtime) {
    runtime.close()
    runtimes.delete(sessionId)
  }
}

/** 切换中转站前检查：有对话正在执行时不允许改动全局配置 */
function ensureNoRunningSessions(): void {
  for (const runtime of runtimes.values()) {
    if (runtime.isRunning()) throw new Error('有对话正在运行，请先停止后再切换配置')
  }
}

/** 配置变更后关闭空闲会话并按新配置重建，同时清空模型 / 技能缓存 */
function resetForConfigChange(): void {
  for (const id of [...runtimes.keys()]) closeRuntime(id)
  modelsCache = null
  modelsInflight = null
  skillsCache.clear()
}

const SKILLS_TTL_MS = 30_000
const SKILLS_TIMEOUT_MS = 15_000
const skillsCache = new Map<string, { at: number; commands: SlashCommandInfo[] }>()
const skillsInflight = new Map<string, Promise<SlashCommandInfo[]>>()

const MODELS_TTL_MS = 60_000
const MODELS_TIMEOUT_MS = 15_000
let modelsCache: { at: number; models: ModelOption[] } | null = null
let modelsInflight: Promise<ModelOption[]> | null = null

const execFileAsync = promisify(execFile)

const FILE_LIST_LIMIT = 20000
const FILES_TTL_MS = 10_000
const filesCache = new Map<string, { at: number; files: string[] }>()
const filesInflight = new Map<string, Promise<string[]>>()
const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'out',
  'build',
  'release',
  'target',
  '.next',
  '.nuxt',
  '.venv',
  'venv',
  '__pycache__',
  '.idea',
  '.vscode',
  '.cache',
  '.turbo',
  'coverage'
])

async function walkWorkspaceFiles(root: string): Promise<string[]> {
  const result: string[] = []
  const queue: string[] = ['']
  while (queue.length > 0 && result.length < FILE_LIST_LIMIT) {
    const rel = queue.shift()!
    const abs = rel ? path.join(root, rel) : root
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(abs, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue
        // 目录以末尾 `/` 标记，便于在 @ 补全中与文件区分
        result.push(`${childRel}/`)
        if (result.length >= FILE_LIST_LIMIT) break
        queue.push(childRel)
      } else if (entry.isFile()) {
        result.push(childRel)
        if (result.length >= FILE_LIST_LIMIT) break
      }
    }
  }
  return result.sort()
}

async function scanWorkspaceFiles(workspacePath: string): Promise<string[]> {
  if (!fs.existsSync(workspacePath)) return []
  try {
    const git = (args: string[]) =>
      execFileAsync('git', ['-C', workspacePath, ...args], {
        encoding: 'utf8',
        timeout: 8000,
        maxBuffer: 32 * 1024 * 1024
      })
    // 已跟踪文件（含子模块内文件）与未跟踪但未被忽略的文件
    const [{ stdout: tracked }, { stdout: others }] = await Promise.all([
      git(['ls-files', '--cached', '--recurse-submodules', '-z']),
      git(['ls-files', '--others', '--exclude-standard', '-z'])
    ])
    const files = new Set<string>()
    // 目录（末尾带 `/`）：git 不直接列出目录，需要从文件路径推导，子模块条目则以 `/` 结尾
    const dirs = new Set<string>()
    const addParentDirs = (filePath: string): void => {
      let idx = filePath.indexOf('/')
      while (idx >= 0) {
        dirs.add(`${filePath.slice(0, idx)}/`)
        idx = filePath.indexOf('/', idx + 1)
      }
    }
    for (const chunk of [tracked, others]) {
      for (const entry of chunk.split('\0')) {
        if (!entry) continue
        if (entry.endsWith('/')) {
          const dir = entry.replace(/\/+$/, '')
          if (!dir) continue
          dirs.add(`${dir}/`)
          addParentDirs(dir)
          continue
        }
        files.add(entry)
        addParentDirs(entry)
      }
    }
    return [...dirs, ...files].sort().slice(0, FILE_LIST_LIMIT)
  } catch {
    // 非 git 仓库或 git 不可用，回退到目录遍历
    return walkWorkspaceFiles(workspacePath)
  }
}

function getWorkspaceFiles(workspacePath: string): Promise<string[]> {
  const cached = filesCache.get(workspacePath)
  if (cached && Date.now() - cached.at < FILES_TTL_MS) {
    return Promise.resolve(cached.files)
  }
  const inflight = filesInflight.get(workspacePath)
  if (inflight) return inflight

  const task = scanWorkspaceFiles(workspacePath)
    .then((files) => {
      filesCache.set(workspacePath, { at: Date.now(), files })
      return files
    })
    .catch((err) => {
      console.warn('[files] 加载文件列表失败', err)
      return cached?.files ?? []
    })
    .finally(() => {
      filesInflight.delete(workspacePath)
    })
  filesInflight.set(workspacePath, task)
  return task
}

const FILE_PREVIEW_TEXT_LIMIT = 512 * 1024
const FILE_PREVIEW_IMAGE_LIMIT = 8 * 1024 * 1024

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif'
}

const LANGUAGE_BY_EXT: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.json': 'json',
  '.jsonc': 'json',
  '.css': 'css',
  '.scss': 'scss',
  '.less': 'less',
  '.html': 'xml',
  '.htm': 'xml',
  '.xml': 'xml',
  '.vue': 'xml',
  '.svelte': 'xml',
  '.md': 'markdown',
  '.mdx': 'markdown',
  '.py': 'python',
  '.rb': 'ruby',
  '.go': 'go',
  '.rs': 'rust',
  '.java': 'java',
  '.kt': 'kotlin',
  '.swift': 'swift',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.hpp': 'cpp',
  '.cs': 'csharp',
  '.php': 'php',
  '.sh': 'bash',
  '.bash': 'bash',
  '.zsh': 'bash',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.toml': 'ini',
  '.ini': 'ini',
  '.sql': 'sql',
  '.graphql': 'graphql',
  '.gql': 'graphql',
  '.dockerfile': 'dockerfile',
  '.diff': 'diff',
  '.patch': 'diff',
  '.txt': 'plaintext',
  '.env': 'properties'
}

function isPathInside(root: string, target: string): boolean {
  const rel = path.relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

const MAX_PASTED_FILE_BYTES = 50 * 1024 * 1024

async function savePastedFile(
  name: string,
  data: Uint8Array
): Promise<{ name: string; path: string; size: number }> {
  if (!data || typeof data.byteLength !== 'number') throw new Error('无效的文件内容')
  if (data.byteLength > MAX_PASTED_FILE_BYTES) {
    throw new Error(`单个文件不能超过 ${MAX_PASTED_FILE_BYTES / 1024 / 1024}MB`)
  }
  const originalName = path.basename(String(name || 'file').replace(/\\/g, '/')) || 'file'
  const safeName =
    originalName.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim() || 'file'
  const dir = path.join(app.getPath('userData'), 'attachments')
  await fs.promises.mkdir(dir, { recursive: true })
  const filePath = path.join(dir, `${Date.now()}-${randomUUID().slice(0, 8)}-${safeName}`)
  await fs.promises.writeFile(filePath, Buffer.from(data.buffer, data.byteOffset, data.byteLength))
  return { name: originalName, path: filePath, size: data.byteLength }
}

async function readWorkspaceFile(workspacePath: string, requestedPath: string): Promise<FilePreview> {
  if (!requestedPath || typeof requestedPath !== 'string') throw new Error('无效的文件路径')
  const root = fs.realpathSync(workspacePath)
  const trimmed = requestedPath.trim()
  // 支持绝对路径与 ~ 路径（Claude 可能读取当前工作区之外的文件）
  const expanded =
    trimmed.startsWith('~/') || trimmed.startsWith('~\\')
      ? path.join(os.homedir(), trimmed.slice(2))
      : trimmed
  const resolved = path.resolve(root, expanded)

  let real: string
  try {
    real = fs.realpathSync(resolved)
  } catch {
    throw new Error(`文件不存在：${requestedPath}`)
  }

  const stat = await fs.promises.stat(real)
  if (stat.isDirectory()) throw new Error('这是文件夹，无法预览')

  // 工作区内展示相对路径，工作区外直接展示绝对路径
  const relPath = isPathInside(root, real)
    ? path.relative(root, real).split(path.sep).join('/')
    : real
  const ext = path.extname(real).toLowerCase()
  const mime = IMAGE_MIME[ext]
  if (mime) {
    if (stat.size > FILE_PREVIEW_IMAGE_LIMIT) {
      throw new Error(`图片过大（${(stat.size / 1024 / 1024).toFixed(1)}MB），无法预览`)
    }
    const buffer = await fs.promises.readFile(real)
    return {
      path: relPath,
      kind: 'image',
      dataUrl: `data:${mime};base64,${buffer.toString('base64')}`,
      size: stat.size,
      mtimeMs: stat.mtimeMs
    }
  }

  const buffer = await fs.promises.readFile(real)
  const sample = buffer.subarray(0, Math.min(buffer.length, 8192))
  const binary = sample.includes(0)
  if (binary) {
    return { path: relPath, kind: 'binary', size: stat.size, mtimeMs: stat.mtimeMs }
  }

  const truncated = buffer.length > FILE_PREVIEW_TEXT_LIMIT
  const content = buffer
    .subarray(0, truncated ? FILE_PREVIEW_TEXT_LIMIT : buffer.length)
    .toString('utf8')
  const language =
    LANGUAGE_BY_EXT[ext] ??
    (path.basename(real).toLowerCase() === 'dockerfile' ? 'dockerfile' : undefined)
  return {
    path: relPath,
    kind: 'text',
    content,
    language,
    markdown: ext === '.md' || ext === '.mdx',
    size: stat.size,
    truncated: truncated || undefined,
    mtimeMs: stat.mtimeMs
  }
}

async function readGitStatus(workspacePath: string): Promise<GitStatus> {
  const notGit: GitStatus = {
    isGit: false,
    current: null,
    branches: [],
    remoteBranches: [],
    dirty: false,
    changedFiles: 0,
    ahead: 0,
    behind: 0
  }
  if (!fs.existsSync(workspacePath)) return notGit
  const runGit = async (args: string[]): Promise<string> => {
    const { stdout } = await execFileAsync('git', ['-C', workspacePath, ...args], {
      encoding: 'utf8',
      timeout: 5000,
      env: gitEnv()
    })
    return stdout.trim()
  }
  try {
    const inside = await runGit(['rev-parse', '--is-inside-work-tree'])
    if (inside !== 'true') return notGit
  } catch {
    return notGit
  }

  let current: string | null = null
  let detachedSha: string | undefined
  try {
    const head = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'])
    if (head === 'HEAD') {
      try {
        detachedSha = await runGit(['rev-parse', '--short', 'HEAD'])
      } catch {
        detachedSha = undefined
      }
    } else {
      current = head
    }
  } catch {
    // 仓库尚无提交等场景，忽略
  }

  let branches: string[] = []
  try {
    const output = await runGit([
      'for-each-ref',
      '--sort=-committerdate',
      '--format=%(refname:short)',
      'refs/heads'
    ])
    branches = output ? output.split('\n').filter(Boolean) : []
  } catch {
    branches = []
  }
  if (current && !branches.includes(current)) branches.unshift(current)

  let remoteBranches: string[] = []
  try {
    const output = await runGit([
      'for-each-ref',
      '--sort=-committerdate',
      '--format=%(refname:short)',
      'refs/remotes'
    ])
    remoteBranches = output
      ? output.split('\n').filter((name) => name && !name.endsWith('/HEAD'))
      : []
  } catch {
    remoteBranches = []
  }

  let changedFiles = 0
  try {
    const statusOut = await runGit(['status', '--porcelain', '-uall'])
    changedFiles = statusOut ? statusOut.split('\n').filter(Boolean).length : 0
  } catch {
    changedFiles = 0
  }

  let ahead = 0
  let behind = 0
  try {
    const counts = await runGit(['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'])
    const [aheadRaw, behindRaw] = counts.split(/\s+/)
    ahead = Number(aheadRaw) || 0
    behind = Number(behindRaw) || 0
  } catch {
    ahead = 0
    behind = 0
  }

  return {
    isGit: true,
    current,
    detachedSha,
    branches,
    remoteBranches,
    dirty: changedFiles > 0,
    changedFiles,
    ahead,
    behind
  }
}

/** 远程分支 origin/feature -> 本地分支名 feature */
function localNameOfRemoteBranch(remoteBranch: string): string {
  const slash = remoteBranch.indexOf('/')
  return slash >= 0 ? remoteBranch.slice(slash + 1) : remoteBranch
}

/** 切换到指定分支（支持本地分支与远程分支），返回实际切到的本地分支名 */
async function checkoutWorkspaceBranch(workspacePath: string, branch: string): Promise<string> {
  if (!branch || branch.startsWith('-')) throw new Error('无效的分支名')
  const status = await readGitStatus(workspacePath)
  if (!status.isGit) throw new Error('该目录不是 git 仓库')
  const isLocal = status.branches.includes(branch)
  const isRemote = !isLocal && status.remoteBranches.includes(branch)
  if (!isLocal && !isRemote) throw new Error(`分支不存在：${branch}`)

  let target = branch
  let args: string[]
  if (isRemote) {
    const localName = localNameOfRemoteBranch(branch)
    if (!localName || localName === branch) throw new Error(`无效的远程分支：${branch}`)
    target = localName
    args = status.branches.includes(localName)
      ? ['checkout', localName]
      : ['checkout', '--track', '-b', localName, branch]
  } else {
    args = ['checkout', branch]
  }

  try {
    await execFileAsync('git', ['-C', workspacePath, ...args], {
      encoding: 'utf8',
      timeout: 15_000,
      env: gitEnv()
    })
  } catch (err) {
    const raw = err as { stderr?: string; message?: string }
    const detail = (raw.stderr || raw.message || '').toString().trim()
    const lines = detail.split('\n').filter(Boolean).slice(0, 3).join('\n')
    throw new Error(lines || `切换到分支 ${branch} 失败`)
  }
  return target
}

/** git 及其 hooks（husky/lint-staged）需要 node/pnpm，补齐 GUI 启动缺失的 PATH */
function gitEnv(): NodeJS.ProcessEnv {
  return { ...buildClaudeEnv(), GIT_TERMINAL_PROMPT: '0' }
}

async function execGit(workspacePath: string, args: string[], timeout = 15_000): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', workspacePath, ...args], {
    encoding: 'utf8',
    timeout,
    maxBuffer: 32 * 1024 * 1024,
    env: gitEnv()
  })
  return stdout
}

function gitErrorDetail(err: unknown, fallback: string): string {
  const raw = err as { stderr?: string; stdout?: string; message?: string }
  const detail = String(raw.stderr || raw.stdout || raw.message || '').trim()
  const lines = detail
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 4)
  return lines.length > 0 ? lines.join('；') : fallback
}

/** 与 /commit-only、/git-commit-push 技能保持一致：疑似敏感文件不自动提交 */
function isSensitiveGitPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/').replace(/^"|"$/g, '')
  const segments = normalized.split('/')
  const name = segments[segments.length - 1] ?? ''
  if (name === '.env') return true
  if (name.startsWith('.env.') && !/\.(example|sample|template)$/i.test(name)) return true
  if (segments.some((seg) => seg === '.secrets')) return true
  if (name === 'settings.local.json') return true
  if (/\.(pem|key|p12|pfx)$/i.test(name)) return true
  if (name === 'id_rsa' || name === 'id_ed25519') return true
  return false
}

function parsePorcelainPaths(line: string): string[] {
  // 形如 "M  src/a.ts" / "R  old -> new" / "?? dir/file"
  const body = line.length > 3 ? line.slice(3) : ''
  const arrowIdx = body.indexOf(' -> ')
  const rawPaths =
    arrowIdx >= 0 ? [body.slice(0, arrowIdx), body.slice(arrowIdx + 4)] : [body]
  return rawPaths.map((p) => p.trim().replace(/^"|"$/g, '')).filter(Boolean)
}

function cleanGeneratedCommitMessage(raw: string): string | null {
  for (const rawLine of raw.split('\n')) {
    let line = rawLine.trim()
    if (!line) continue
    line = line.replace(/^```[a-zA-Z]*\s*/, '').replace(/```$/, '').trim()
    line = line
      .replace(/^[-*•]\s*/, '')
      .replace(/^\d+[.)]\s*/, '')
      .replace(/^提交信息[:：]\s*/, '')
      .replace(/^["'`“”]+|["'`“”]+$/g, '')
      .trim()
    if (!line) continue
    // 过滤 API 报错等非提交信息文本
    if (/^(api\s*error|error|错误)[:：\s]/i.test(line)) continue
    if (!/^[a-zA-Z]+(?:\([^)]*\))?!?[:：]\s*\S/.test(line)) continue
    return line.length > 100 ? line.slice(0, 100) : line
  }
  return null
}

const COMMIT_MESSAGE_TIMEOUT_MS = 20_000

async function generateCommitMessage(
  workspacePath: string,
  context: { status: string; stat: string; log: string; diff: string }
): Promise<string | null> {
  if (!claudePath) return null
  const prompt = [
    '请根据下面的 git 变更生成一条单行中文提交信息。',
    '要求：使用 Conventional Commits 格式（如 feat: / fix: / docs: / refactor: / chore:），参考最近提交的风格，简洁概括主要改动；只输出这一行提交信息本身，不要解释、不要引号、不要代码块。',
    '',
    '最近提交：',
    context.log || '（无）',
    '',
    '变更状态：',
    context.status || '（无）',
    '',
    '变更统计：',
    context.stat || '（无）',
    '',
    '变更内容（可能已截断）：',
    context.diff || '（无）'
  ].join('\n')
  const abortController = new AbortController()
  const timer = setTimeout(() => abortController.abort(), COMMIT_MESSAGE_TIMEOUT_MS)
  try {
    const q = query({
      prompt,
      options: {
        cwd: workspacePath,
        pathToClaudeCodeExecutable: claudePath,
        permissionMode: 'default',
        allowedTools: [],
        maxTurns: 1,
        model: store.getIndex().lastModel || undefined,
        persistSession: false,
        // 与对话会话保持一致：需要加载用户/项目设置里的模型与鉴权配置（如第三方中转的环境变量）
        settingSources: ['user', 'project', 'local'],
        systemPrompt: '你是一个只返回单行 git 提交信息的助手。不要调用任何工具。',
        abortController,
        env: buildClaudeEnv(),
        ...claudeSpawnOptions(claudePath),
        stderr: () => {}
      }
    })
    for await (const msg of q) {
      if (msg.type === 'result') {
        if (msg.subtype !== 'success' || msg.is_error) {
          // SDK 会把 API 错误（如 403）放在 success result 的 result 字段里，需按 is_error 判断
          console.warn('[git] 生成提交信息失败，使用默认信息', msg.subtype === 'success' ? msg.result : msg.subtype)
          return null
        }
        return cleanGeneratedCommitMessage(msg.result)
      }
    }
    return null
  } catch (err) {
    console.warn('[git] 生成提交信息失败，使用默认信息', err)
    return null
  } finally {
    clearTimeout(timer)
  }
}

function fallbackCommitMessage(files: string[]): string {
  const count = files.length
  const first = files[0] ? path.basename(files[0]) : ''
  const docsOnly = count > 0 && files.every((f) => /\.(md|mdx|txt)$/i.test(f))
  const prefix = docsOnly ? 'docs' : 'chore'
  if (count === 0) return `${prefix}: 更新文件`
  if (count === 1) return `${prefix}: 更新 ${first}`
  return `${prefix}: 更新 ${first} 等 ${count} 个文件`
}

async function currentBranchName(workspacePath: string): Promise<string | null> {
  try {
    const head = (await execGit(workspacePath, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
    return head && head !== 'HEAD' ? head : null
  } catch {
    return null
  }
}

async function getUpstreamName(workspacePath: string): Promise<string | null> {
  try {
    const upstream = (
      await execGit(workspacePath, [
        'rev-parse',
        '--abbrev-ref',
        '--symbolic-full-name',
        '@{upstream}'
      ])
    ).trim()
    return upstream || null
  } catch {
    return null
  }
}

async function hasUpstreamBranch(workspacePath: string): Promise<boolean> {
  return Boolean(await getUpstreamName(workspacePath))
}

async function preferredRemote(workspacePath: string): Promise<string | null> {
  try {
    const remotes = (await execGit(workspacePath, ['remote'], 5000))
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    if (remotes.includes('origin')) return 'origin'
    return remotes[0] ?? null
  } catch {
    return null
  }
}

async function countUpstreamDelta(workspacePath: string): Promise<{ ahead: number; behind: number }> {
  try {
    const out = (
      await execGit(workspacePath, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'], 5000)
    ).trim()
    const [aheadRaw, behindRaw] = out.split(/\s+/)
    return { ahead: Number(aheadRaw) || 0, behind: Number(behindRaw) || 0 }
  } catch {
    return { ahead: 0, behind: 0 }
  }
}

/** 推送被拒绝是否因为远端有新提交（non-fast-forward / fetch first） */
function isNonFastForwardPushError(err: unknown): boolean {
  const raw = err as { stderr?: string; stdout?: string; message?: string }
  const text = [raw?.stderr, raw?.stdout, raw?.message].filter(Boolean).join('\n')
  return /\[rejected\]|Updates were rejected because|\(fetch first\)|\(non-fast-forward\)|tip of your current branch is behind|remote contains work that you do not have|更新被拒绝/i.test(
    text
  )
}

function isConflictDetail(detail: string): boolean {
  return /CONFLICT|could not apply|Automatic merge failed|Merge conflict|Resolve all conflicts/i.test(
    detail
  )
}

async function hasUnmergedConflicts(workspacePath: string): Promise<boolean> {
  try {
    const out = await execGit(workspacePath, ['diff', '--name-only', '--diff-filter=U'], 5000)
    return out.trim().length > 0
  } catch {
    return false
  }
}

async function abortRebaseQuietly(workspacePath: string): Promise<void> {
  try {
    await execGit(workspacePath, ['rebase', '--abort'], 10_000)
  } catch {
    // 没有进行中的 rebase 时忽略
  }
}

async function abortMergeQuietly(workspacePath: string): Promise<void> {
  try {
    await execGit(workspacePath, ['merge', '--abort'], 10_000)
  } catch {
    // 没有进行中的 merge 时忽略
  }
}

async function pushCurrentBranch(workspacePath: string): Promise<void> {
  const hasUpstream = await hasUpstreamBranch(workspacePath)
  await execGit(workspacePath, hasUpstream ? ['push'] : ['push', '-u', 'origin', 'HEAD'], 120_000)
}

/**
 * 推送当前分支；如果远端有领先提交导致被拒绝（non-fast-forward），
 * 自动拉取（rebase）合并远端更新后重试一次。参考 VS Code：先同步再推送。
 * 发生冲突时会中止 rebase，保留本地提交并抛出明确错误。
 */
async function pushCurrentBranchWithSync(
  workspacePath: string
): Promise<{ autoPulled: boolean }> {
  try {
    await pushCurrentBranch(workspacePath)
    return { autoPulled: false }
  } catch (err) {
    if (!isNonFastForwardPushError(err)) {
      throw new Error(gitErrorDetail(err, 'git push 执行失败'))
    }
  }

  const branch = await currentBranchName(workspacePath)
  const upstream = await getUpstreamName(workspacePath)
  if (branch && upstream) {
    try {
      // 本地提交已经在 HEAD 上，rebase 到上游最新提交之上
      await execGit(workspacePath, ['pull', '--rebase'], 120_000)
    } catch (err) {
      await abortRebaseQuietly(workspacePath)
      const detail = gitErrorDetail(err, 'git pull --rebase 执行失败')
      if (isConflictDetail(detail) || (await hasUnmergedConflicts(workspacePath))) {
        throw new Error(
          `远端有新提交，自动合并时发生冲突，已保留本地提交；请手动拉取并解决冲突后再推送（${detail}）`
        )
      }
      throw new Error(`远端有新提交，自动拉取失败：${detail}`)
    }
  } else {
    // 未设置上游（例如首次 push -u 时远端已有同名分支）
    const remote = await preferredRemote(workspacePath)
    if (!branch || !remote) {
      throw new Error('推送被拒绝：远端分支有更新，但当前分支未设置上游，无法自动合并')
    }
    try {
      await execGit(
        workspacePath,
        ['fetch', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`],
        120_000
      )
      await execGit(
        workspacePath,
        ['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${branch}`],
        5000
      )
    } catch {
      throw new Error(`推送被拒绝，且无法获取远端分支 ${remote}/${branch}`)
    }
    try {
      await execGit(workspacePath, ['rebase', `${remote}/${branch}`], 120_000)
    } catch (err) {
      await abortRebaseQuietly(workspacePath)
      const detail = gitErrorDetail(err, 'git rebase 执行失败')
      if (isConflictDetail(detail) || (await hasUnmergedConflicts(workspacePath))) {
        throw new Error(
          `远端有新提交，自动合并时发生冲突，已保留本地提交；请手动拉取并解决冲突后再推送（${detail}）`
        )
      }
      throw new Error(`远端有新提交，自动合并失败：${detail}`)
    }
  }

  try {
    await pushCurrentBranch(workspacePath)
  } catch (err) {
    throw new Error(`已自动合并远端更新，但重新推送失败：${gitErrorDetail(err, 'git push 执行失败')}`)
  }
  return { autoPulled: true }
}

async function commitWorkspace(workspacePath: string, push: boolean): Promise<GitCommitResult> {
  const status = await readGitStatus(workspacePath)
  if (!status.isGit) throw new Error('该目录不是 git 仓库')

  const porcelain = await execGit(workspacePath, ['status', '--porcelain', '-uall'])
  const entries = porcelain.split('\n').filter((line) => line.length > 0)

  if (entries.length === 0) {
    if (!push) throw new Error('没有可提交的变更')
    const hasUpstream = await hasUpstreamBranch(workspacePath)
    const delta = hasUpstream ? await countUpstreamDelta(workspacePath) : { ahead: 0, behind: 0 }
    const branch = status.current ?? (await currentBranchName(workspacePath)) ?? 'HEAD'
    if (hasUpstream && delta.ahead === 0 && delta.behind === 0) {
      throw new Error('没有可提交的变更，当前分支已与远程同步')
    }
    if (hasUpstream && delta.ahead === 0 && delta.behind > 0) {
      // 本地没有领先提交、仅落后远端：拉取远端更新
      try {
        await execGit(workspacePath, ['pull', '--ff-only'], 120_000)
      } catch (err) {
        const detail = gitErrorDetail(err, 'git pull 执行失败')
        if (await hasUnmergedConflicts(workspacePath)) {
          throw new Error(`拉取远端更新时发生冲突：${detail}`)
        }
        throw new Error(`拉取远端更新失败：${detail}`)
      }
      return {
        hash: '',
        branch,
        message: `已拉取远端更新（${delta.behind} 个提交）`,
        pushed: false,
        pulledOnly: true,
        files: 0
      }
    }
    try {
      const sync = await pushCurrentBranchWithSync(workspacePath)
      return {
        hash: '',
        branch,
        message: '',
        pushed: true,
        files: 0,
        ...(sync.autoPulled ? { autoPulled: true } : {})
      }
    } catch (err) {
      throw new Error(`推送失败：${err instanceof Error ? err.message : gitErrorDetail(err, 'git push 执行失败')}`)
    }
  }

  const changedPaths = entries.flatMap(parsePorcelainPaths)
  const sensitive = [...new Set(changedPaths.filter(isSensitiveGitPath))]
  if (sensitive.length > 0) {
    const list = sensitive.slice(0, 3).join('、')
    const more = sensitive.length > 3 ? ` 等 ${sensitive.length} 个文件` : ''
    throw new Error(`检测到疑似敏感文件：${list}${more}，已取消提交，请手动处理`)
  }

  await execGit(workspacePath, ['add', '-A'], 30_000)
  const stagedFiles = (await execGit(workspacePath, ['diff', '--cached', '--name-only']))
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  if (stagedFiles.length === 0) throw new Error('没有可提交的变更')

  const [stat, log, diff] = await Promise.all([
    execGit(workspacePath, ['diff', '--cached', '--stat']).catch(() => ''),
    execGit(workspacePath, ['log', '-5', '--oneline']).catch(() => ''),
    execGit(workspacePath, ['diff', '--cached', '--unified=0'], 20_000).catch(() => '')
  ])
  let message = await generateCommitMessage(workspacePath, {
    status: entries.slice(0, 60).join('\n'),
    stat: stat.trim().slice(-3000),
    log: log.trim(),
    diff: diff.slice(0, 6000)
  })
  if (!message) message = fallbackCommitMessage(stagedFiles)

  try {
    await execGit(workspacePath, ['commit', '-m', message], 60_000)
  } catch (err) {
    throw new Error(`提交失败：${gitErrorDetail(err, 'git commit 执行失败')}`)
  }
  const hash = (await execGit(workspacePath, ['rev-parse', '--short', 'HEAD'])).trim()
  const branch = status.current ?? (await currentBranchName(workspacePath)) ?? 'HEAD'
  let autoPulled = false
  if (push) {
    try {
      const sync = await pushCurrentBranchWithSync(workspacePath)
      autoPulled = sync.autoPulled
    } catch (err) {
      const detail =
        err instanceof Error ? err.message : gitErrorDetail(err, 'git push 执行失败')
      throw new Error(`已提交 ${hash}（${message}），但推送失败：${detail}`)
    }
  }
  return {
    hash,
    branch,
    message,
    pushed: push,
    files: stagedFiles.length,
    ...(autoPulled ? { autoPulled: true } : {})
  }
}

interface BranchUpstreamInfo {
  remote: string
  remoteBranch: string
  ref: string
}

async function getBranchUpstream(
  workspacePath: string,
  branch: string
): Promise<BranchUpstreamInfo | null> {
  let ref = ''
  try {
    ref = (
      await execGit(
        workspacePath,
        ['for-each-ref', '--format=%(upstream)', `refs/heads/${branch}`],
        5000
      )
    ).trim()
  } catch {
    ref = ''
  }
  if (!ref) return null

  let remote = ''
  try {
    remote = (
      await execGit(workspacePath, ['config', '--get', `branch.${branch}.remote`], 5000)
    ).trim()
  } catch {
    remote = ''
  }
  let merge = ''
  try {
    merge = (
      await execGit(workspacePath, ['config', '--get', `branch.${branch}.merge`], 5000)
    ).trim()
  } catch {
    merge = ''
  }

  let remoteBranch = merge.startsWith('refs/heads/') ? merge.slice('refs/heads/'.length) : ''
  if (!remote && ref.startsWith('refs/remotes/')) {
    const rest = ref.slice('refs/remotes/'.length)
    const idx = rest.indexOf('/')
    if (idx > 0) remote = rest.slice(0, idx)
  }
  if (!remoteBranch) {
    if (remote && ref.startsWith(`refs/remotes/${remote}/`)) {
      remoteBranch = ref.slice(`refs/remotes/${remote}/`.length)
    } else if (ref.startsWith('refs/remotes/')) {
      const rest = ref.slice('refs/remotes/'.length)
      const idx = rest.indexOf('/')
      remoteBranch = idx >= 0 ? rest.slice(idx + 1) : rest
    } else {
      remoteBranch = branch
    }
  }
  return { remote, remoteBranch, ref }
}

async function revParseHead(workspacePath: string): Promise<string> {
  try {
    return (await execGit(workspacePath, ['rev-parse', 'HEAD'], 5000)).trim()
  } catch {
    return ''
  }
}

/** 拉取当前分支持有的上游分支：fetch + merge（与 VS Code 默认 Pull 行为一致） */
async function pullCurrentBranch(
  workspacePath: string,
  branch: string,
  options: { fetched: boolean; strict: boolean }
): Promise<GitPullBranchOutcome> {
  const upstream = await getBranchUpstream(workspacePath, branch)
  if (!upstream) {
    if (options.strict) throw new Error(`当前分支 ${branch} 没有设置上游分支，无法拉取`)
    return { branch, status: 'skipped', message: '未设置上游分支' }
  }

  if (!options.fetched && upstream.remote && upstream.remote !== '.') {
    try {
      await execGit(workspacePath, ['fetch', upstream.remote], 120_000)
    } catch (err) {
      const detail = gitErrorDetail(err, 'git fetch 执行失败')
      if (options.strict) throw new Error(`获取远端更新失败：${detail}`)
      return { branch, status: 'failed', message: detail }
    }
  }

  try {
    await execGit(workspacePath, ['rev-parse', '--verify', '--quiet', upstream.ref], 5000)
  } catch {
    return { branch, status: 'skipped', message: '上游分支不存在' }
  }

  let ahead = 0
  let behind = 0
  try {
    const counts = (
      await execGit(
        workspacePath,
        ['rev-list', '--left-right', '--count', `refs/heads/${branch}...${upstream.ref}`],
        10_000
      )
    ).trim()
    const [aheadRaw, behindRaw] = counts.split(/\s+/)
    ahead = Number(aheadRaw) || 0
    behind = Number(behindRaw) || 0
  } catch {
    ahead = 0
    behind = 0
  }

  if (behind === 0) {
    return {
      branch,
      status: 'up-to-date',
      behind: 0,
      ...(ahead > 0 ? { message: `本地领先上游 ${ahead} 个提交` } : {})
    }
  }

  const beforeHead = await revParseHead(workspacePath)
  try {
    await execGit(workspacePath, ['merge', '--no-edit', upstream.ref], 120_000)
  } catch (err) {
    const detail = gitErrorDetail(err, 'git merge 执行失败')
    if ((await hasUnmergedConflicts(workspacePath)) || isConflictDetail(detail)) {
      // 保留冲突现场，用户可在源代码管理面板解决冲突后提交
      return { branch, status: 'conflict', behind, message: detail }
    }
    await abortMergeQuietly(workspacePath)
    return { branch, status: 'failed', behind, message: detail }
  }
  const afterHead = await revParseHead(workspacePath)
  if (beforeHead && afterHead && beforeHead === afterHead) {
    return { branch, status: 'up-to-date', behind: 0 }
  }
  return { branch, status: 'updated', behind }
}

/** 非当前分支只做快进更新，不产生合并提交；分叉或领先时跳过 */
async function fastForwardLocalBranch(
  workspacePath: string,
  branch: string
): Promise<GitPullBranchOutcome> {
  if (!branch || branch.startsWith('-')) {
    return { branch, status: 'skipped', message: '无效的分支名' }
  }
  const upstream = await getBranchUpstream(workspacePath, branch)
  if (!upstream) return { branch, status: 'skipped', message: '未设置上游分支' }

  try {
    await execGit(workspacePath, ['rev-parse', '--verify', '--quiet', upstream.ref], 5000)
  } catch {
    return { branch, status: 'skipped', message: '上游分支不存在' }
  }

  let ahead = 0
  let behind = 0
  try {
    const counts = (
      await execGit(
        workspacePath,
        ['rev-list', '--left-right', '--count', `refs/heads/${branch}...${upstream.ref}`],
        10_000
      )
    ).trim()
    const [aheadRaw, behindRaw] = counts.split(/\s+/)
    ahead = Number(aheadRaw) || 0
    behind = Number(behindRaw) || 0
  } catch {
    return { branch, status: 'failed', message: '无法比较本地分支与上游' }
  }

  if (behind === 0) {
    return {
      branch,
      status: 'up-to-date',
      behind: 0,
      ...(ahead > 0 ? { message: `本地领先上游 ${ahead} 个提交` } : {})
    }
  }
  if (ahead > 0) {
    return {
      branch,
      status: 'skipped',
      behind,
      message: `本地有 ${ahead} 个未合并提交，与上游已分叉`
    }
  }
  try {
    await execGit(
      workspacePath,
      ['merge-base', '--is-ancestor', `refs/heads/${branch}`, upstream.ref],
      5000
    )
  } catch {
    return { branch, status: 'skipped', behind, message: '无法快进到上游' }
  }
  try {
    await execGit(workspacePath, ['branch', '-f', branch, upstream.ref], 10_000)
  } catch (err) {
    return { branch, status: 'failed', behind, message: gitErrorDetail(err, '更新分支失败') }
  }
  return { branch, status: 'updated', behind }
}

function summarizePullOutcomes(scope: GitPullScope, outcomes: GitPullBranchOutcome[]): string {
  if (scope === 'current') {
    const o = outcomes[0]
    if (!o) return '没有可拉取的分支'
    switch (o.status) {
      case 'updated':
        return `已拉取分支 ${o.branch}：更新 ${o.behind ?? 0} 个提交`
      case 'up-to-date':
        return o.message ? `分支 ${o.branch} 已是最新（${o.message}）` : `分支 ${o.branch} 已是最新`
      case 'conflict':
        return `拉取分支 ${o.branch} 时发生冲突，请解决冲突后再提交`
      case 'failed':
        return `拉取分支 ${o.branch} 失败：${o.message ?? '未知错误'}`
      default:
        return o.message ?? `分支 ${o.branch} 无需拉取`
    }
  }

  const updated = outcomes.filter((o) => o.status === 'updated')
  const conflicts = outcomes.filter((o) => o.status === 'conflict')
  const failed = outcomes.filter((o) => o.status === 'failed')
  const skipped = outcomes.filter((o) => o.status === 'skipped')
  if (conflicts.length > 0) {
    return `拉取全部分支时 ${conflicts[0].branch} 发生冲突，请解决冲突后再提交`
  }
  const parts: string[] = []
  if (updated.length > 0) {
    const names = updated.map((o) => o.branch)
    const shown =
      names.slice(0, 3).join('、') + (names.length > 3 ? ` 等 ${names.length} 个` : '')
    const commits = updated.reduce((sum, o) => sum + (o.behind ?? 0), 0)
    parts.push(`已更新 ${updated.length} 个分支：${shown}`)
    if (commits > 0) parts.push(`共拉取 ${commits} 个提交`)
  } else if (failed.length === 0) {
    parts.push('已获取远端更新，所有本地分支已是最新')
  }
  if (failed.length > 0) {
    const f = failed[0]
    parts.push(`${f.branch} 更新失败${f.message ? `：${f.message}` : ''}`)
    if (failed.length > 1) parts.push(`另有 ${failed.length - 1} 个分支失败`)
  }
  if (skipped.length > 0) parts.push(`${skipped.length} 个分支已跳过`)
  return parts.join('，') || '拉取完成'
}

/** 拉取远端更新到本地：current 只拉取当前分支；all 先 fetch 全部远端并更新所有本地分支 */
async function pullWorkspace(workspacePath: string, scope: GitPullScope): Promise<GitPullResult> {
  const status = await readGitStatus(workspacePath)
  if (!status.isGit) throw new Error('该目录不是 git 仓库')
  const current = await currentBranchName(workspacePath)

  if (scope !== 'all') {
    if (!current) throw new Error('当前处于分离 HEAD 状态，无法拉取当前分支')
    const outcome = await pullCurrentBranch(workspacePath, current, {
      fetched: false,
      strict: true
    })
    return {
      scope: 'current',
      fetched: false,
      current,
      branches: [outcome],
      updated: outcome.status === 'updated',
      conflict: outcome.status === 'conflict',
      summary: summarizePullOutcomes('current', [outcome])
    }
  }

  const remotes = (await execGit(workspacePath, ['remote'], 5000))
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  if (remotes.length === 0) throw new Error('该仓库没有配置远端仓库')
  try {
    await execGit(workspacePath, ['fetch', '--all', '--prune', '--tags'], 120_000)
  } catch (err) {
    throw new Error(`获取远端更新失败：${gitErrorDetail(err, 'git fetch 执行失败')}`)
  }

  const branchesRaw = await execGit(
    workspacePath,
    ['for-each-ref', '--format=%(refname:short)', 'refs/heads'],
    10_000
  )
  const branches = branchesRaw
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  const outcomes: GitPullBranchOutcome[] = []
  let conflict = false
  for (const branch of branches) {
    if (conflict) {
      outcomes.push({
        branch,
        status: 'skipped',
        message: '存在未解决的冲突，已暂停其余分支更新'
      })
      continue
    }
    const outcome =
      branch === current
        ? await pullCurrentBranch(workspacePath, branch, { fetched: true, strict: false })
        : await fastForwardLocalBranch(workspacePath, branch)
    outcomes.push(outcome)
    if (outcome.status === 'conflict') conflict = true
  }
  return {
    scope: 'all',
    fetched: true,
    current,
    branches: outcomes,
    updated: outcomes.some((o) => o.status === 'updated'),
    conflict,
    summary: summarizePullOutcomes('all', outcomes)
  }
}

function mapGitStatusCode(code: string): GitChangeStatus | null {
  switch (code) {
    case 'A':
      return 'added'
    case 'M':
    case 'T':
      return 'modified'
    case 'D':
      return 'deleted'
    case 'R':
      return 'renamed'
    case 'C':
      return 'added'
    case 'U':
      return 'conflicted'
    default:
      return null
  }
}

/** 解析 `git status --porcelain=v1 -z -uall`，拆分为暂存区与工作区两组改动 */
async function readGitChanges(workspacePath: string): Promise<GitChanges> {
  const empty: GitChanges = { isGit: false, staged: [], unstaged: [] }
  if (!fs.existsSync(workspacePath)) return empty
  try {
    const inside = (
      await execGit(workspacePath, ['rev-parse', '--is-inside-work-tree'], 5000)
    ).trim()
    if (inside !== 'true') return empty
  } catch {
    return empty
  }

  let raw: string
  try {
    raw = await execGit(
      workspacePath,
      ['status', '--porcelain=v1', '-z', '-uall', '--find-renames'],
      10_000
    )
  } catch {
    return { isGit: true, staged: [], unstaged: [] }
  }

  const staged: GitChange[] = []
  const unstaged: GitChange[] = []
  const tokens = raw.split('\0')
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i]
    if (!entry || entry.length < 3) continue
    const x = entry[0]
    const y = entry[1]
    const p = entry.slice(3)
    if (!p) continue

    if (x === '?' && y === '?') {
      unstaged.push({ path: p, status: 'untracked' })
      continue
    }
    if (x === '!' && y === '!') continue

    // 重命名 / 复制的 -z 输出：`XY new\0old\0`
    let origPath: string | undefined
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const orig = tokens[i + 1]
      if (orig) {
        origPath = orig
        i++
      }
    }

    const conflict =
      x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')
    if (conflict) {
      unstaged.push({ path: p, status: 'conflicted', ...(origPath ? { origPath } : {}) })
      continue
    }

    const indexStatus = mapGitStatusCode(x)
    if (indexStatus) {
      staged.push({ path: p, status: indexStatus, ...(origPath ? { origPath } : {}) })
    }
    const workStatus = mapGitStatusCode(y)
    if (workStatus) {
      unstaged.push({ path: p, status: workStatus })
    }
  }

  const byPath = (a: GitChange, b: GitChange): number => a.path.localeCompare(b.path)
  staged.sort(byPath)
  unstaged.sort(byPath)
  return { isGit: true, staged, unstaged }
}

const GIT_DIFF_MAX_CHARS = 300_000
const GIT_UNTRACKED_MAX_BYTES = 1024 * 1024
const GIT_UNTRACKED_MAX_LINES = 5000

function parseUnifiedDiff(raw: string): GitDiffHunk[] {
  const hunks: GitDiffHunk[] = []
  let current: GitDiffHunk | null = null
  const lines = raw.replace(/\n$/, '').split('\n')
  for (const line of lines) {
    if (line.startsWith('@@')) {
      const end = line.indexOf('@@', 2)
      const header = end >= 0 ? line.slice(0, end + 2) : line
      current = { header, lines: [] }
      hunks.push(current)
      continue
    }
    if (!current) continue
    if (line.startsWith('+')) current.lines.push({ kind: 'add', text: line.slice(1) })
    else if (line.startsWith('-')) current.lines.push({ kind: 'del', text: line.slice(1) })
    else if (line.startsWith('\\')) continue
    else current.lines.push({ kind: 'ctx', text: line.startsWith(' ') ? line.slice(1) : line })
  }
  return hunks
}

/** 未跟踪文件没有 git diff 输出：读取文件内容，整篇作为新增行返回 */
async function readUntrackedDiff(workspacePath: string, relPath: string): Promise<GitFileDiff> {
  const root = fs.realpathSync(workspacePath)
  const target = path.resolve(root, relPath)
  if (!isPathInside(root, target)) throw new Error('无效的文件路径')
  let stat: fs.Stats
  try {
    stat = await fs.promises.stat(target)
  } catch {
    throw new Error(`文件不存在：${relPath}`)
  }
  const base: GitFileDiff = {
    path: relPath,
    staged: false,
    status: 'untracked',
    binary: false,
    hunks: []
  }
  if (!stat.isFile()) return { ...base, note: '不是普通文件，无法显示差异' }
  if (stat.size === 0) return { ...base, note: '空文件' }

  const truncated = stat.size > GIT_UNTRACKED_MAX_BYTES
  const size = Math.min(stat.size, GIT_UNTRACKED_MAX_BYTES)
  const buffer = Buffer.alloc(size)
  const handle = await fs.promises.open(target, 'r')
  try {
    await handle.read(buffer, 0, size, 0)
  } finally {
    await handle.close()
  }
  const sample = buffer.subarray(0, Math.min(size, 8192))
  if (sample.includes(0)) return { ...base, binary: true }

  let lines = buffer
    .toString('utf8')
    .replace(/\r\n/g, '\n')
    .split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  let lineTruncated = false
  if (lines.length > GIT_UNTRACKED_MAX_LINES) {
    lines = lines.slice(0, GIT_UNTRACKED_MAX_LINES)
    lineTruncated = true
  }
  if (lines.length === 0) {
    return { ...base, note: '空文件', truncated: truncated || undefined }
  }
  return {
    ...base,
    hunks: [
      {
        header: `@@ -0,0 +1,${lines.length} @@`,
        lines: lines.map((line) => ({ kind: 'add' as const, text: line }))
      }
    ],
    truncated: truncated || lineTruncated || undefined
  }
}

async function readGitDiff(
  workspacePath: string,
  payload: { path: string; staged: boolean; status: GitChangeStatus; origPath?: string }
): Promise<GitFileDiff> {
  const relPath = typeof payload?.path === 'string' ? payload.path : ''
  if (!relPath || relPath.includes('\0')) throw new Error('无效的文件路径')
  const staged = Boolean(payload?.staged)
  const status: GitChangeStatus = payload?.status ?? 'modified'
  if (!staged && status === 'untracked') {
    return readUntrackedDiff(workspacePath, relPath)
  }

  const args = ['diff', '--no-color', '--no-ext-diff', '--find-renames', '--unified=3']
  if (staged) args.push('--cached')
  args.push('--', relPath)
  // 重命名时把旧路径一并交给 git，才能识别为 rename 而不是「新增 + 删除」
  const origPath = typeof payload?.origPath === 'string' ? payload.origPath : ''
  if (origPath && !origPath.includes('\0') && origPath !== relPath) args.push(origPath)

  let raw: string
  try {
    raw = await execGit(workspacePath, args, 20_000)
  } catch (err) {
    throw new Error(`读取差异失败：${gitErrorDetail(err, 'git diff 执行失败')}`)
  }

  return parseGitFileDiff(raw, relPath, staged, status)
}

/** 将 git diff 原始输出解析为界面使用的逐行差异结构 */
function parseGitFileDiff(
  raw: string,
  relPath: string,
  staged: boolean,
  status: GitChangeStatus
): GitFileDiff {
  const binary = /^Binary files .* differ$/m.test(raw) || raw.includes('GIT binary patch')
  const truncated = raw.length > GIT_DIFF_MAX_CHARS
  const hunks = parseUnifiedDiff(truncated ? raw.slice(0, GIT_DIFF_MAX_CHARS) : raw)
  let note: string | undefined
  if (!binary && hunks.length === 0) {
    const from = /^rename from (.+)$/m.exec(raw)?.[1]
    const to = /^rename to (.+)$/m.exec(raw)?.[1]
    if (from && to) note = `文件已重命名：${from} → ${to}（无内容改动）`
    else note = '没有内容差异'
  }
  return {
    path: relPath,
    staged,
    status,
    binary,
    note,
    hunks,
    truncated: truncated || undefined
  }
}

const GIT_LOG_PAGE_SIZE = 50
const GIT_LOG_MAX_PAGE_SIZE = 200
const GIT_LOG_FIELD_SEP = '\x1f'

function parseGitRefs(raw: string): GitCommitRef[] {
  const refs: GitCommitRef[] = []
  const seen = new Set<string>()
  const push = (name: string, type: GitCommitRef['type']): void => {
    const trimmed = name.trim()
    if (!trimmed) return
    const key = `${type}:${trimmed}`
    if (seen.has(key)) return
    seen.add(key)
    refs.push({ name: trimmed, type })
  }
  for (const part of raw.split(',')) {
    const item = part.trim()
    if (!item) continue
    if (item.startsWith('HEAD -> ')) {
      push(item.slice('HEAD -> '.length).replace(/^refs\/heads\//, ''), 'head')
    } else if (item === 'HEAD') {
      push('HEAD', 'head')
    } else if (item.startsWith('tag: ')) {
      push(item.slice('tag: '.length).replace(/^refs\/tags\//, ''), 'tag')
    } else if (item.includes(' -> ')) {
      // 符号引用（例如 origin/HEAD -> origin/main）不展示
      continue
    } else if (item.startsWith('refs/remotes/')) {
      push(item.slice('refs/remotes/'.length), 'remote')
    } else if (item.startsWith('refs/heads/')) {
      push(item.slice('refs/heads/'.length), 'branch')
    } else if (item.startsWith('refs/tags/')) {
      push(item.slice('refs/tags/'.length), 'tag')
    }
  }
  const order: Record<GitCommitRef['type'], number> = { head: 0, branch: 1, remote: 2, tag: 3 }
  return refs.sort((a, b) => order[a.type] - order[b.type])
}

/** 把 git remote 地址转换为可在浏览器打开的仓库网页地址 */
function remoteToWebUrl(raw: string): string | undefined {
  let url = raw.trim()
  if (!url) return undefined
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(url)
  if (!hasScheme) {
    // SCP 风格：git@github.com:user/repo.git
    const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(url)
    if (!scp) return undefined
    url = `https://${scp[1]}/${scp[2]}`
  } else if (url.startsWith('ssh://') || url.startsWith('git://')) {
    try {
      const parsed = new URL(url)
      url = `https://${parsed.hostname}${parsed.pathname}`
    } catch {
      return undefined
    }
  } else if (url.startsWith('http://')) {
    url = `https://${url.slice('http://'.length)}`
  } else if (!url.startsWith('https://')) {
    return undefined
  }
  url = url.replace(/\.git$/i, '').replace(/\/+$/, '')
  return /^https:\/\/[^/]+/i.test(url) ? url : undefined
}

async function readRemoteWebUrl(workspacePath: string): Promise<string | undefined> {
  const tryRemote = async (name: string): Promise<string | undefined> => {
    try {
      const raw = (await execGit(workspacePath, ['remote', 'get-url', name], 5000)).trim()
      return remoteToWebUrl(raw)
    } catch {
      return undefined
    }
  }
  const origin = await tryRemote('origin')
  if (origin) return origin
  try {
    const remotes = (await execGit(workspacePath, ['remote'], 5000))
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    for (const name of remotes) {
      const url = await tryRemote(name)
      if (url) return url
    }
  } catch {
    // 没有配置远程
  }
  return undefined
}

/** 读取工作区的提交历史（Git 时间线） */
async function readGitLog(
  workspacePath: string,
  options: GitLogOptions = {}
): Promise<GitLog> {
  const scope: GitLogScope = options.all ? 'all' : 'head'
  const rawRef = typeof options.ref === 'string' ? options.ref.trim() : ''
  // 分支名以 - 开头会被 git 当作参数，直接忽略按 HEAD 处理
  const ref = scope === 'head' && rawRef && !rawRef.startsWith('-') ? rawRef : undefined
  const empty: GitLog = {
    isGit: false,
    scope,
    ...(ref ? { ref } : {}),
    commits: [],
    hasMore: false
  }
  if (!fs.existsSync(workspacePath)) return empty
  try {
    const inside = (
      await execGit(workspacePath, ['rev-parse', '--is-inside-work-tree'], 5000)
    ).trim()
    if (inside !== 'true') return empty
  } catch {
    return empty
  }

  const limitRaw = Number.isFinite(Number(options.limit)) ? Number(options.limit) : GIT_LOG_PAGE_SIZE
  const limit = Math.max(1, Math.min(GIT_LOG_MAX_PAGE_SIZE, Math.floor(limitRaw)))
  const skipRaw = Number.isFinite(Number(options.skip)) ? Number(options.skip) : 0
  const skip = Math.max(0, Math.floor(skipRaw))

  const args = [
    'log',
    '-z',
    '--decorate=full',
    `--max-count=${limit + 1}`,
    `--skip=${skip}`
  ]
  if (scope === 'all') {
    // 所有本地 / 远程分支与标签：合并后等价于全部分支历史，但不包含 refs/stash
    args.push('--branches', '--remotes', '--tags')
    // 分离 HEAD 时也要包含当前提交
    try {
      await execGit(workspacePath, ['rev-parse', '--verify', '--quiet', 'HEAD'], 5000)
      args.push('HEAD')
    } catch {
      // 尚无提交时忽略
    }
  } else if (ref) {
    // 仅查看指定分支的提交记录，不会切换工作区分支（ref 已校验不以 - 开头）
    args.push(ref)
  }
  args.push(
    `--format=%H${GIT_LOG_FIELD_SEP}%h${GIT_LOG_FIELD_SEP}%P${GIT_LOG_FIELD_SEP}%an${GIT_LOG_FIELD_SEP}%ae${GIT_LOG_FIELD_SEP}%at${GIT_LOG_FIELD_SEP}%D${GIT_LOG_FIELD_SEP}%s${GIT_LOG_FIELD_SEP}%b`
  )

  const webUrl = await readRemoteWebUrl(workspacePath)
  let raw: string
  try {
    raw = await execGit(workspacePath, args, 20_000)
  } catch {
    // 尚无任何提交的仓库 git log 会报错，此时返回空历史
    return {
      isGit: true,
      scope,
      ...(ref ? { ref } : {}),
      commits: [],
      hasMore: false,
      ...(webUrl ? { webUrl } : {})
    }
  }

  const commits: GitCommit[] = []
  let hasMore = false
  for (const record of raw.split('\0')) {
    if (!record) continue
    const fields = record.replace(/^\n+/, '').split(GIT_LOG_FIELD_SEP)
    const hash = fields[0]
    if (!hash) continue
    if (commits.length >= limit) {
      hasMore = true
      break
    }
    const body = (fields[8] ?? '').trim()
    const authoredAt = Number(fields[5]) * 1000
    commits.push({
      hash,
      shortHash: fields[1] ?? hash.slice(0, 7),
      parents: (fields[2] ?? '').split(/\s+/).filter(Boolean),
      authorName: fields[3] ?? '',
      authorEmail: fields[4] ?? '',
      authoredAt: Number.isFinite(authoredAt) ? authoredAt : 0,
      subject: fields[7] || '(无提交信息)',
      ...(body ? { body } : {}),
      refs: parseGitRefs(fields[6] ?? '')
    })
  }
  return {
    isGit: true,
    scope,
    ...(ref ? { ref } : {}),
    commits,
    hasMore,
    ...(webUrl ? { webUrl } : {})
  }
}

function normalizeGitHash(hash: unknown): string {
  const value = typeof hash === 'string' ? hash.trim() : ''
  if (!/^[0-9a-f]{7,40}$/i.test(value)) throw new Error('无效的提交哈希')
  return value
}

function hasCommitParent(workspacePath: string, hash: string): Promise<string | null> {
  return execGit(workspacePath, ['rev-parse', '--verify', '--quiet', `${hash}^`], 5000)
    .then((out) => out.trim() || null)
    .catch(() => null)
}

/** 读取某次提交改动的文件列表（合并提交对比第一个父提交） */
async function readGitCommitFiles(workspacePath: string, hashInput: unknown): Promise<GitCommitFiles> {
  const hash = normalizeGitHash(hashInput)
  const parent = await hasCommitParent(workspacePath, hash)
  let raw: string
  try {
    raw = parent
      ? await execGit(
          workspacePath,
          ['diff', '--name-status', '-M', '-z', parent, hash],
          20_000
        )
      : await execGit(
          workspacePath,
          ['diff-tree', '--root', '--no-commit-id', '--name-status', '-r', '-M', '-z', hash],
          20_000
        )
  } catch (err) {
    throw new Error(`读取提交改动失败：${gitErrorDetail(err, 'git diff 执行失败')}`)
  }

  const files: GitChange[] = []
  const tokens = raw.split('\0')
  for (let i = 0; i < tokens.length; i++) {
    const statusToken = tokens[i]
    if (!statusToken) continue
    const code = statusToken[0]
    const status = mapGitStatusCode(code)
    if (!status) continue
    if (code === 'R' || code === 'C') {
      const origPath = tokens[i + 1]
      const newPath = tokens[i + 2]
      if (!origPath || !newPath) break
      i += 2
      files.push(
        code === 'R'
          ? { path: newPath, origPath, status: 'renamed' }
          : { path: newPath, status: 'added' }
      )
    } else {
      const filePath = tokens[i + 1]
      if (!filePath) break
      i += 1
      files.push({ path: filePath, status })
    }
  }
  return { hash, files }
}

/** 读取某次提交的改动统计（文件数、新增行、删除行），合并提交对比第一个父提交 */
async function readGitCommitStats(
  workspacePath: string,
  hashInput: unknown
): Promise<GitCommitStats> {
  const hash = normalizeGitHash(hashInput)
  const parent = await hasCommitParent(workspacePath, hash)
  let raw: string
  try {
    raw = parent
      ? await execGit(workspacePath, ['diff', '--numstat', '-z', '-M', parent, hash], 20_000)
      : await execGit(
          workspacePath,
          ['diff-tree', '--root', '--no-commit-id', '--numstat', '-r', '-M', '-z', hash],
          20_000
        )
  } catch (err) {
    throw new Error(`读取提交统计失败：${gitErrorDetail(err, 'git diff 执行失败')}`)
  }

  let files = 0
  let insertions = 0
  let deletions = 0
  const tokens = raw.split('\0')
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (!token) continue
    const parts = token.split('\t')
    if (parts.length < 3) continue
    files += 1
    const add = Number(parts[0])
    const del = Number(parts[1])
    if (Number.isFinite(add)) insertions += add
    if (Number.isFinite(del)) deletions += del
    // 重命名 / 复制：`新增\t删除\t\0旧路径\0新路径\0`，跳过后续两个路径字段
    if (parts[2] === '') i += 2
  }
  return { hash, files, insertions, deletions }
}

/** 查看某次提交里某个文件的 diff（合并提交对比第一个父提交） */
async function readGitCommitDiff(
  workspacePath: string,
  payload: { hash: unknown; path: unknown; status?: GitChangeStatus; origPath?: unknown }
): Promise<GitFileDiff> {
  const hash = normalizeGitHash(payload?.hash)
  const relPath = typeof payload?.path === 'string' ? payload.path : ''
  if (!relPath || relPath.includes('\0')) throw new Error('无效的文件路径')
  const status: GitChangeStatus = payload?.status ?? 'modified'
  const origPath = typeof payload?.origPath === 'string' ? payload.origPath : ''
  const paths = [relPath]
  if (origPath && !origPath.includes('\0') && origPath !== relPath) paths.push(origPath)

  const parent = await hasCommitParent(workspacePath, hash)
  let raw: string
  try {
    raw = parent
      ? await execGit(
          workspacePath,
          [
            'diff',
            '--no-color',
            '--no-ext-diff',
            '--find-renames',
            '--unified=3',
            parent,
            hash,
            '--',
            ...paths
          ],
          20_000
        )
      : await execGit(
          workspacePath,
          [
            'show',
            '--no-color',
            '--no-ext-diff',
            '--find-renames',
            '--unified=3',
            '--format=',
            hash,
            '--',
            ...paths
          ],
          20_000
        )
  } catch (err) {
    throw new Error(`读取差异失败：${gitErrorDetail(err, 'git diff 执行失败')}`)
  }
  return parseGitFileDiff(raw, relPath, false, status)
}

function validateGitPathList(paths: unknown): string[] {
  if (!Array.isArray(paths)) throw new Error('无效的文件列表')
  const list = paths.filter(
    (p): p is string => typeof p === 'string' && p.length > 0 && !p.includes('\0')
  )
  if (list.length === 0) throw new Error('没有需要处理的文件')
  return list
}

async function stageWorkspacePaths(workspacePath: string, paths: unknown): Promise<void> {
  const list = validateGitPathList(paths)
  try {
    await execGit(workspacePath, ['add', '-A', '--', ...list], 30_000)
  } catch (err) {
    throw new Error(`暂存失败：${gitErrorDetail(err, 'git add 执行失败')}`)
  }
}

async function unstageWorkspacePaths(workspacePath: string, paths: unknown): Promise<void> {
  const list = validateGitPathList(paths)
  let hasHead = true
  try {
    await execGit(workspacePath, ['rev-parse', '--verify', '--quiet', 'HEAD'], 5000)
  } catch {
    hasHead = false
  }
  try {
    if (hasHead) {
      await execGit(workspacePath, ['reset', '-q', 'HEAD', '--', ...list], 30_000)
    } else {
      // 尚无任何提交时不能 reset HEAD，改用 rm --cached
      await execGit(workspacePath, ['rm', '-r', '--cached', '-q', '--', ...list], 30_000)
    }
  } catch (err) {
    throw new Error(`取消暂存失败：${gitErrorDetail(err, 'git reset 执行失败')}`)
  }
}

async function discardWorkspacePaths(workspacePath: string, paths: unknown): Promise<void> {
  const list = validateGitPathList(paths)
  const changes = await readGitChanges(workspacePath)
  if (!changes.isGit) throw new Error('该目录不是 git 仓库')

  const untracked: string[] = []
  const tracked: string[] = []
  for (const p of list) {
    const entry = changes.unstaged.find((c) => c.path === p)
    if (!entry) continue
    if (entry.status === 'conflicted') throw new Error('请先解决冲突后再操作')
    if (entry.status === 'untracked') untracked.push(p)
    else tracked.push(p)
  }
  if (untracked.length === 0 && tracked.length === 0) {
    throw new Error('这些文件没有可放弃的未暂存改动')
  }

  if (untracked.length > 0) {
    const root = fs.realpathSync(workspacePath)
    for (const relPath of untracked) {
      const resolved = path.resolve(root, relPath)
      if (!isPathInside(root, resolved)) throw new Error('无效的文件路径')
      try {
        await fs.promises.rm(resolved, { force: true })
      } catch (err) {
        throw new Error(`删除文件失败：${(err as Error).message}`)
      }
    }
  }
  if (tracked.length > 0) {
    try {
      await execGit(workspacePath, ['checkout', '--', ...tracked], 20_000)
    } catch (err) {
      throw new Error(`放弃更改失败：${gitErrorDetail(err, 'git checkout 执行失败')}`)
    }
  }
}

function getWorkspacePath(workspaceId: string): string {
  const workspace = store.getIndex().workspaces.find((w) => w.id === workspaceId)
  if (!workspace) throw new Error('工作区不存在')
  return workspace.path
}

function normalizeCommands(raw: unknown[]): SlashCommandInfo[] {
  const byName = new Map<string, SlashCommandInfo>()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    if (typeof r.name !== 'string' || !r.name) continue

    const ending = typeof r.descriptionEnding === 'string' ? r.descriptionEnding : ''
    let description = typeof r.description === 'string' ? r.description : ''
    let source: string | undefined
    if (ending) {
      if (description.endsWith(ending)) description = description.slice(0, -ending.length)
      source = ending.trim().replace(/^\(|\)$/g, '') || undefined
    }
    // 内置命令往往带更简洁的菜单描述
    const menuDescription =
      typeof r.menuDescription === 'string' ? r.menuDescription.trim() : ''
    if (menuDescription) description = menuDescription

    const aliases = Array.isArray(r.aliases)
      ? r.aliases.filter((a): a is string => typeof a === 'string' && a.length > 0)
      : undefined

    if (byName.has(r.name)) continue
    byName.set(r.name, {
      name: r.name,
      description: description.trim(),
      argumentHint: typeof r.argumentHint === 'string' ? r.argumentHint : '',
      aliases: aliases && aliases.length > 0 ? aliases : undefined,
      builtin: Boolean(r.builtin),
      source
    })
  }
  return [...byName.values()].sort(
    (a, b) => Number(Boolean(a.builtin)) - Number(Boolean(b.builtin)) || a.name.localeCompare(b.name)
  )
}

async function fetchWorkspaceCommands(workspacePath: string): Promise<SlashCommandInfo[]> {
  if (!claudePath) return []
  const abortController = new AbortController()
  let timer: NodeJS.Timeout | undefined
  try {
    const q = query({
      prompt: (async function* (): AsyncGenerator<never> {
        await new Promise<void>(() => {})
      })(),
      options: {
        cwd: workspacePath,
        pathToClaudeCodeExecutable: claudePath,
        permissionMode: 'default',
        includePartialMessages: false,
        settingSources: ['user', 'project', 'local'],
        abortController,
        env: buildClaudeEnv(),
        ...claudeSpawnOptions(claudePath),
        stderr: () => {}
      }
    })
    const commands = await Promise.race([
      q.supportedCommands(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('获取技能列表超时')), SKILLS_TIMEOUT_MS)
      })
    ])
    return normalizeCommands(commands as unknown[])
  } finally {
    if (timer) clearTimeout(timer)
    abortController.abort()
  }
}

function getWorkspaceCommands(workspacePath: string): Promise<SlashCommandInfo[]> {
  const cached = skillsCache.get(workspacePath)
  if (cached && Date.now() - cached.at < SKILLS_TTL_MS) {
    return Promise.resolve(cached.commands)
  }
  const inflight = skillsInflight.get(workspacePath)
  if (inflight) return inflight

  const task = fetchWorkspaceCommands(workspacePath)
    .then((commands) => {
      skillsCache.set(workspacePath, { at: Date.now(), commands })
      return commands
    })
    .catch((err) => {
      console.warn('[skills] 加载技能列表失败', err)
      return cached?.commands ?? []
    })
    .finally(() => {
      skillsInflight.delete(workspacePath)
    })
  skillsInflight.set(workspacePath, task)
  return task
}

async function fetchModels(): Promise<ModelOption[]> {
  if (!claudePath) return []
  const abortController = new AbortController()
  let timer: NodeJS.Timeout | undefined
  try {
    const q = query({
      prompt: (async function* (): AsyncGenerator<never> {
        await new Promise<void>(() => {})
      })(),
      options: {
        cwd: os.homedir(),
        pathToClaudeCodeExecutable: claudePath,
        permissionMode: 'default',
        includePartialMessages: false,
        settingSources: ['user', 'project', 'local'],
        abortController,
        env: buildClaudeEnv(),
        ...claudeSpawnOptions(claudePath),
        stderr: () => {}
      }
    })
    const raw = await Promise.race([
      q.supportedModels(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('获取模型列表超时')), MODELS_TIMEOUT_MS)
      })
    ])
    return raw.map((m) => ({
      value: m.value,
      displayName: m.displayName,
      description: m.description,
      resolvedModel: m.resolvedModel
    }))
  } finally {
    if (timer) clearTimeout(timer)
    abortController.abort()
  }
}

function getModels(): Promise<ModelOption[]> {
  if (modelsCache && Date.now() - modelsCache.at < MODELS_TTL_MS) {
    return Promise.resolve(modelsCache.models)
  }
  if (modelsInflight) return modelsInflight
  const task = fetchModels()
    .then((models) => {
      modelsCache = { at: Date.now(), models }
      return models
    })
    .catch((err) => {
      console.warn('[models] 加载模型列表失败', err)
      return modelsCache?.models ?? []
    })
    .finally(() => {
      modelsInflight = null
    })
  modelsInflight = task
  return task
}

/**
 * 未打包的开发模式直接使用 osascript 兜底（见 sendNotification）：osascript 发出的通知
 * 归属「脚本编辑器」，图标是脚本编辑器、点击也会跳到脚本编辑器，正式包不能使用，
 * 必须走原生 Notification。参数通过 argv 传入，避免字符串拼进 AppleScript 被注入。
 */
function showFallbackNotification(title: string, body: string): void {
  if (process.platform !== 'darwin' || app.isPackaged) return
  execFileAsync(
    'osascript',
    [
      '-e',
      'on run argv',
      '-e',
      'display notification (item 2 of argv) with title (item 1 of argv)',
      '-e',
      'end run',
      title,
      body
    ],
    { timeout: 5000 }
  ).catch((err) => {
    console.warn('[notify] 备用通知也失败了', err)
  })
}

/** 窗口被关闭时点击通知，等窗口重新加载完成后再把会话跳转请求发给渲染进程 */
let pendingNotifySessionId: string | null = null

function openSessionFromNotification(sessionId: string): void {
  if (process.platform === 'darwin') app.focus({ steal: true })
  if (!mainWindow || mainWindow.isDestroyed()) {
    pendingNotifySessionId = sessionId
    createWindow()
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  if (!mainWindow.isVisible()) mainWindow.show()
  mainWindow.focus()
  mainWindow.webContents.send('notify:click', { sessionId })
}

function sendNotification(sessionId: string, title: string, body: string): void {
  // 未打包的开发模式下，Electron 自身二进制没有可授权的应用身份，原生 Notification
  // 会以 UNErrorDomain 错误 1（Notifications are not allowed）失败，直接走 osascript 兜底。
  if (process.platform === 'darwin' && !app.isPackaged) {
    showFallbackNotification(title, body)
    return
  }
  if (!Notification.isSupported()) {
    showFallbackNotification(title, body)
    return
  }
  // macOS 上通知的图标和点击后激活的应用由应用包本身决定（自动使用应用图标），
  // 因此正式包必须正确签名，不能退回 osascript。
  const notification = new Notification({ title, body })
  activeNotifications.add(notification)
  let fellBack = false
  const cleanup = (): void => {
    activeNotifications.delete(notification)
  }
  notification.on('click', () => {
    cleanup()
    openSessionFromNotification(sessionId)
  })
  notification.on('close', cleanup)
  notification.on('failed', (_event, error) => {
    console.warn('[notify] 系统通知失败', error)
    cleanup()
    if (fellBack) return
    fellBack = true
    showFallbackNotification(title, body)
  })
  notification.show()
}

function registerIpc(): void {
  ipcMain.handle('app:init', (): InitData => {
    const index = store.getIndex()
    return {
      workspaces: index.workspaces,
      sessions: index.sessions.map(sessionState),
      claudePath,
      appVersion: app.getVersion(),
      lastActiveSessionId: index.lastActiveSessionId,
      usage: store.getUsageEntries()
    }
  })

  ipcMain.handle('workspace:add', async ({ }, requestedPath?: string): Promise<Workspace | null> => {
    let dir: string
    if (typeof requestedPath === 'string' && requestedPath) {
      try {
        if (!fs.statSync(requestedPath).isDirectory()) return null
      } catch {
        return null
      }
      dir = requestedPath
    } else {
      if (!mainWindow) return null
      const lastWorkspace =
        store.getRecentWorkspaces()[0]?.path ?? store.getIndex().workspaces[0]?.path
      let defaultPath: string | undefined
      if (lastWorkspace) {
        try {
          const parent = path.dirname(lastWorkspace)
          if (fs.statSync(parent).isDirectory()) defaultPath = parent
        } catch {
          // 上次路径已不存在时忽略，使用系统默认目录
        }
      }
      const result = await dialog.showOpenDialog(mainWindow, {
        title: '选择工作区文件夹',
        defaultPath,
        properties: ['openDirectory', 'createDirectory']
      })
      if (result.canceled || result.filePaths.length === 0) return null
      dir = result.filePaths[0]
    }
    const same = store.getIndex().workspaces.find((w) => w.path === dir)
    if (same) {
      // 重新添加已归档的项目时自动取消归档
      if (same.archived) store.setWorkspaceArchived(same.id, false)
      store.recordRecentWorkspace({ name: same.name, path: same.path })
      return same
    }
    const workspace: Workspace = {
      id: randomUUID(),
      name: path.basename(dir) || dir,
      path: dir,
      createdAt: Date.now()
    }
    store.addWorkspace(workspace)
    store.recordRecentWorkspace({ name: workspace.name, path: workspace.path })
    return workspace
  })

  ipcMain.handle('workspace:recent', () => store.getRecentWorkspaces())

  ipcMain.handle('workspace:removeRecent', ({ }, targetPath: string) => {
    store.removeRecentWorkspace(typeof targetPath === 'string' ? targetPath : '')
  })

  ipcMain.handle('workspace:reorder', ({ }, orderedIds: string[]) => {
    store.reorderWorkspaces(Array.isArray(orderedIds) ? orderedIds : [])
  })

  ipcMain.handle(
    'workspace:setArchived',
    ({ }, payload: { workspaceId: string; archived: boolean }) => {
      const workspace = store.setWorkspaceArchived(payload.workspaceId, Boolean(payload.archived))
      if (!workspace) throw new Error('工作区不存在')
    }
  )

  ipcMain.handle('workspace:remove', ({ }, workspaceId: string) => {
    const index = store.getIndex()
    const sessionIds = index.sessions.filter((s) => s.workspaceId === workspaceId).map((s) => s.id)
    for (const id of sessionIds) closeRuntime(id)
    terminals.closeWorkspace(workspaceId)
    store.removeWorkspace(workspaceId)
    send('workspace:removed', { workspaceId, sessionIds })
    return { sessionIds }
  })

  ipcMain.handle('session:create', ({ }, workspaceId: string): SessionState => {
    const workspace = store.getIndex().workspaces.find((w) => w.id === workspaceId)
    if (!workspace) throw new Error('工作区不存在')
    const now = Date.now()
    const meta: SessionMeta = {
      id: randomUUID(),
      workspaceId,
      title: '新对话',
      permissionMode: 'bypassPermissions',
      model: store.getIndex().lastModel || undefined,
      createdAt: now,
      updatedAt: now
    }
    store.addSession(meta)
    store.setLastActiveSession(meta.id)
    return { ...meta, running: false }
  })

  ipcMain.handle(
    'session:reorder',
    ({ }, payload: { workspaceId: string; orderedIds: string[] }) => {
      if (!payload?.workspaceId || !Array.isArray(payload.orderedIds)) return
      store.reorderSessions(payload.workspaceId, payload.orderedIds)
    }
  )

  ipcMain.handle('session:delete', ({ }, sessionId: string) => {
    closeRuntime(sessionId)
    store.removeSession(sessionId)
    send('session:deleted', { sessionId })
  })

  ipcMain.handle('session:get', ({ }, sessionId: string) => {
    const meta = store.getSessionMeta(sessionId)
    if (!meta) throw new Error('会话不存在')
    const runtime = runtimes.get(sessionId)
    return {
      state: sessionState(meta),
      messages: runtime ? runtime.getMessages() : store.loadSessionMessages(sessionId)
    }
  })

  ipcMain.handle(
    'session:setTitle',
    ({ }, payload: { sessionId: string; title: string }) => {
      const title = String(payload?.title ?? '').trim().slice(0, 200)
      if (!title) throw new Error('标题不能为空')
      const meta = store.setSessionTitle(payload.sessionId, title)
      if (!meta) throw new Error('会话不存在')
      // 运行中的会话持有 meta 副本，同步标题，避免下一次状态回调把它覆盖掉
      const runtime = runtimes.get(meta.id)
      if (runtime) runtime.getMeta().title = title
      send('session:state', { sessionId: meta.id, state: sessionState(meta) } satisfies SessionPatch)
    }
  )

  ipcMain.handle('session:setArchived', ({ }, payload: { sessionId: string; archived: boolean }) => {
    const meta = store.updateSession(payload.sessionId, {
      archived: payload.archived ? true : undefined
    })
    if (!meta) throw new Error('会话不存在')
    send('session:state', { sessionId: meta.id, state: sessionState(meta) } satisfies SessionPatch)
  })

  ipcMain.handle('session:setActive', ({ }, sessionId: string | null) => {
    if (sessionId && !store.getSessionMeta(sessionId)) return
    store.setLastActiveSession(sessionId ?? undefined)
  })

  ipcMain.handle(
    'chat:send',
    async (
      { },
      payload: {
        sessionId: string
        text: string
        images?: ImageAttachment[]
        files?: FileAttachment[]
      }
    ) => {
      const meta = store.getSessionMeta(payload.sessionId)
      if (!meta) throw new Error('会话不存在')
      const runtime = getOrCreateRuntime(meta)
      await runtime.send(
        payload.text ?? '',
        Array.isArray(payload.images) ? payload.images : [],
        Array.isArray(payload.files) ? payload.files : []
      )
      store.setLastActiveSession(meta.id)
    }
  )

  ipcMain.handle(
    'chat:edit',
    async (
      { },
      payload: {
        sessionId: string
        messageId: string
        text: string
        images?: ImageAttachment[]
        files?: FileAttachment[]
      }
    ) => {
      const meta = store.getSessionMeta(payload.sessionId)
      if (!meta) throw new Error('会话不存在')
      const runtime = getOrCreateRuntime(meta)
      await runtime.editAndResend(
        payload.messageId,
        payload.text ?? '',
        Array.isArray(payload.images) ? payload.images : [],
        Array.isArray(payload.files) ? payload.files : []
      )
      store.setLastActiveSession(meta.id)
    }
  )

  ipcMain.handle('chat:stop', async ({ }, sessionId: string) => {
    const runtime = runtimes.get(sessionId)
    if (runtime) await runtime.stop()
  })

  ipcMain.handle('session:setModel', async ({ }, payload: { sessionId: string; model: string }) => {
    const meta = store.getSessionMeta(payload.sessionId)
    if (!meta) return
    const runtime = getOrCreateRuntime(meta)
    await runtime.setModel(payload.model)
    store.setLastModel(payload.model || undefined)
  })

  ipcMain.handle(
    'session:setPermissionMode',
    async ({ }, payload: { sessionId: string; mode: PermissionMode }) => {
      const meta = store.getSessionMeta(payload.sessionId)
      if (!meta) return
      const runtime = getOrCreateRuntime(meta)
      await runtime.setPermissionMode(payload.mode)
    }
  )

  ipcMain.handle('permission:respond', ({ }, decision: PermissionDecision) => {
    for (const runtime of runtimes.values()) {
      runtime.resolvePermission(decision.requestId, decision.decision, decision.message)
    }
  })

  ipcMain.handle('question:respond', ({ }, response: QuestionAnswer) => {
    for (const runtime of runtimes.values()) {
      runtime.resolveQuestion(response.requestId, response)
    }
  })

  ipcMain.handle('shell:openExternal', async ({ }, payload: { url: string }) => {
    try {
      const parsed = new URL(payload.url)
      if (['http:', 'https:', 'mailto:'].includes(parsed.protocol)) {
        await shell.openExternal(payload.url)
      }
    } catch {
      // 非法 URL 忽略
    }
  })

  ipcMain.handle('shell:revealPath', ({ }, payload: { path: string }) => {
    shell.showItemInFolder(payload.path)
  })

  ipcMain.handle('shell:openPath', async ({ }, payload: { path: string }): Promise<void> => {
    const target = typeof payload?.path === 'string' ? payload.path : ''
    if (!target) throw new Error('无效的文件夹路径')
    let stat: fs.Stats
    try {
      stat = await fs.promises.stat(target)
    } catch {
      throw new Error(`文件夹不存在：${target}`)
    }
    if (!stat.isDirectory()) throw new Error(`不是文件夹：${target}`)
    const error = await shell.openPath(target)
    if (error) throw new Error(`无法打开文件夹：${error}`)
  })

  ipcMain.handle('clipboard:write', ({ }, payload: { text: string }) => {
    clipboard.writeText(payload.text)
  })

  ipcMain.handle('git:status', ({ }, workspaceId: string): Promise<GitStatus> => {
    try {
      return readGitStatus(getWorkspacePath(workspaceId))
    } catch {
      return Promise.resolve({
        isGit: false,
        current: null,
        branches: [],
        remoteBranches: [],
        dirty: false,
        changedFiles: 0,
        ahead: 0,
        behind: 0
      })
    }
  })

  ipcMain.handle('git:changes', ({ }, workspaceId: string): Promise<GitChanges> => {
    try {
      return readGitChanges(getWorkspacePath(workspaceId))
    } catch {
      return Promise.resolve({ isGit: false, staged: [], unstaged: [] })
    }
  })

  ipcMain.handle(
    'git:diff',
    (
      { },
      payload: {
        workspaceId: string
        path: string
        staged: boolean
        status: GitChangeStatus
        origPath?: string
      }
    ): Promise<GitFileDiff> => {
      return readGitDiff(getWorkspacePath(payload.workspaceId), payload)
    }
  )

  ipcMain.handle(
    'git:stage',
    ({ }, payload: { workspaceId: string; paths: string[] }): Promise<void> => {
      return stageWorkspacePaths(getWorkspacePath(payload.workspaceId), payload.paths)
    }
  )

  ipcMain.handle(
    'git:unstage',
    ({ }, payload: { workspaceId: string; paths: string[] }): Promise<void> => {
      return unstageWorkspacePaths(getWorkspacePath(payload.workspaceId), payload.paths)
    }
  )

  ipcMain.handle(
    'git:discard',
    ({ }, payload: { workspaceId: string; paths: string[] }): Promise<void> => {
      return discardWorkspacePaths(getWorkspacePath(payload.workspaceId), payload.paths)
    }
  )

  ipcMain.handle('git:checkout', ({ }, payload: { workspaceId: string; branch: string }) => {
    return checkoutWorkspaceBranch(getWorkspacePath(payload.workspaceId), payload.branch)
  })

  ipcMain.handle(
    'git:commit',
    ({ }, payload: { workspaceId: string; push?: boolean }): Promise<GitCommitResult> => {
      return commitWorkspace(getWorkspacePath(payload.workspaceId), Boolean(payload.push))
    }
  )

  ipcMain.handle(
    'git:pull',
    ({ }, payload: { workspaceId: string; scope?: GitPullScope }): Promise<GitPullResult> => {
      const scope: GitPullScope = payload?.scope === 'all' ? 'all' : 'current'
      return pullWorkspace(getWorkspacePath(payload.workspaceId), scope)
    }
  )

  ipcMain.handle(
    'git:log',
    (
      { },
      payload: { workspaceId: string; limit?: number; skip?: number; all?: boolean; ref?: string }
    ): Promise<GitLog> => {
      const scope: GitLogScope = payload?.all ? 'all' : 'head'
      try {
        return readGitLog(getWorkspacePath(payload.workspaceId), payload)
      } catch {
        return Promise.resolve({ isGit: false, scope, commits: [], hasMore: false })
      }
    }
  )

  ipcMain.handle(
    'git:commitFiles',
    ({ }, payload: { workspaceId: string; hash: string }): Promise<GitCommitFiles> => {
      return readGitCommitFiles(getWorkspacePath(payload.workspaceId), payload.hash)
    }
  )

  ipcMain.handle(
    'git:commitStats',
    ({ }, payload: { workspaceId: string; hash: string }): Promise<GitCommitStats> => {
      return readGitCommitStats(getWorkspacePath(payload.workspaceId), payload.hash)
    }
  )

  ipcMain.handle(
    'git:commitDiff',
    (
      { },
      payload: {
        workspaceId: string
        hash: string
        path: string
        status: GitChangeStatus
        origPath?: string
      }
    ): Promise<GitFileDiff> => {
      return readGitCommitDiff(getWorkspacePath(payload.workspaceId), payload)
    }
  )

  ipcMain.handle('app:notify', ({ }, payload: { sessionId: string; title: string; body: string }) => {
    sendNotification(
      String(payload.sessionId ?? ''),
      String(payload.title || 'Claude Workbench'),
      String(payload.body || '')
    )
  })

  ipcMain.handle('app:setTheme', ({ }, source: ThemeSource) => {
    const next: ThemeSource = source === 'light' || source === 'dark' ? source : 'system'
    nativeTheme.themeSource = next
    const dark = next === 'dark' || (next === 'system' && nativeTheme.shouldUseDarkColors)
    const background = dark ? '#1a1918' : '#f8f4ed'
    mainWindow?.setBackgroundColor(background)
    if (process.platform === 'win32' && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setTitleBarOverlay({
        color: background,
        symbolColor: dark ? '#e8e4dc' : '#4a463f',
        height: WINDOWS_TITLEBAR_HEIGHT
      })
    }
  })

  ipcMain.handle('skills:list', ({ }, workspaceId: string): Promise<SlashCommandInfo[]> => {
    const workspace = store.getIndex().workspaces.find((w) => w.id === workspaceId)
    if (!workspace) return Promise.resolve([])
    return getWorkspaceCommands(workspace.path)
  })

  ipcMain.handle('models:list', (): Promise<ModelOption[]> => getModels())

  ipcMain.handle('providers:list', () => providers.list())

  ipcMain.handle('providers:create', ({ }, input: ClaudeProviderInput) =>
    providers.create(input)
  )

  ipcMain.handle(
    'providers:update',
    ({ }, payload: { id: string; input: ClaudeProviderInput }) => {
      const isCurrent = providers.list().currentId === payload?.id
      if (isCurrent) {
        ensureNoRunningSessions()
        const next = providers.update(payload.id, payload.input)
        resetForConfigChange()
        return next
      }
      return providers.update(payload?.id, payload?.input)
    }
  )

  ipcMain.handle('providers:delete', ({ }, id: string) => providers.remove(id))

  ipcMain.handle('providers:switch', ({ }, id: string) => {
    ensureNoRunningSessions()
    const next = providers.switch(id)
    resetForConfigChange()
    return next
  })

  ipcMain.handle('providers:clear', () => {
    ensureNoRunningSessions()
    const next = providers.clearSelection()
    resetForConfigChange()
    return next
  })

  ipcMain.handle('providers:test', ({ }, input: ClaudeProviderInput) =>
    providers.test(input)
  )

  ipcMain.handle('files:list', ({ }, workspaceId: string): Promise<string[]> => {
    const workspace = store.getIndex().workspaces.find((w) => w.id === workspaceId)
    if (!workspace) return Promise.resolve([])
    return getWorkspaceFiles(workspace.path)
  })

  ipcMain.handle('files:read', ({ }, payload: { workspaceId: string; path: string }) => {
    return readWorkspaceFile(getWorkspacePath(payload.workspaceId), payload.path)
  })

  ipcMain.handle('terminal:list', ({ }, workspaceId: string) => {
    getWorkspacePath(workspaceId)
    return terminals.list(workspaceId)
  })

  ipcMain.handle('terminal:create', ({ }, workspaceId: string) => {
    return terminals.create(workspaceId, getWorkspacePath(workspaceId))
  })

  ipcMain.handle(
    'terminal:run',
    ({ }, payload: { terminalId: string; command: string }) => {
      terminals.run(payload.terminalId, typeof payload.command === 'string' ? payload.command : '')
    }
  )

  ipcMain.handle(
    'terminal:complete',
    ({ }, payload: { terminalId: string; input: string; cursor: number }) => {
      return terminals.complete(
        payload.terminalId,
        typeof payload.input === 'string' ? payload.input : '',
        Number(payload.cursor)
      )
    }
  )

  ipcMain.handle('terminal:input', ({ }, payload: { terminalId: string; data: string }) => {
    terminals.input(payload.terminalId, typeof payload.data === 'string' ? payload.data : '')
  })

  ipcMain.handle(
    'terminal:resize',
    ({ }, payload: { terminalId: string; cols: number; rows: number }) => {
      terminals.resize(payload.terminalId, Number(payload.cols), Number(payload.rows))
    }
  )

  ipcMain.handle('terminal:stop', ({ }, terminalId: string) => {
    terminals.stop(terminalId)
  })

  ipcMain.handle('terminal:close', ({ }, terminalId: string) => {
    terminals.close(terminalId)
  })

  ipcMain.handle('terminal:clear', ({ }, terminalId: string) => {
    terminals.clear(terminalId)
  })

  ipcMain.handle('terminal:scripts', ({ }, workspaceId: string) => {
    return readTerminalScripts(getWorkspacePath(workspaceId))
  })

  ipcMain.handle(
    'files:importPasted',
    ({ }, payload: { name: string; data: Uint8Array }) => {
      return savePastedFile(payload?.name, payload?.data)
    }
  )

  registerSpeechIpc((event) => send('speech:event', event))
}

const WINDOWS_TITLEBAR_HEIGHT = 38

function createWindow(): void {
  const dark = nativeTheme.shouldUseDarkColors
  const background = dark ? '#1a1918' : '#f8f4ed'
  const windowOptions: BrowserWindowConstructorOptions = {
    width: 1320,
    height: 860,
    minWidth: 960,
    minHeight: 620,
    title: 'Claude Workbench',
    show: false,
    backgroundColor: background,
    webPreferences: {
      preload: path.join(import.meta.dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  }
  if (process.platform === 'darwin') {
    windowOptions.titleBarStyle = 'hiddenInset'
    windowOptions.trafficLightPosition = { x: 16, y: 18 }
  } else if (process.platform === 'win32') {
    windowOptions.titleBarStyle = 'hidden'
    windowOptions.titleBarOverlay = {
      color: background,
      symbolColor: dark ? '#e8e4dc' : '#4a463f',
      height: WINDOWS_TITLEBAR_HEIGHT
    }
  }
  mainWindow = new BrowserWindow(windowOptions)

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show()
  })

  mainWindow.webContents.once('did-finish-load', () => {
    if (!pendingNotifySessionId || !mainWindow || mainWindow.isDestroyed()) return
    const sessionId = pendingNotifySessionId
    pendingNotifySessionId = null
    mainWindow.webContents.send('notify:click', { sessionId })
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) {
    void mainWindow.loadURL(devUrl)
  } else {
    void mainWindow.loadFile(path.join(import.meta.dirname, '../renderer/index.html'))
  }
}

app.whenReady().then(() => {
  app.setName('Claude Workbench')
  if (process.platform === 'win32') {
    // 与 electron-builder appId 保持一致，Windows toast 通知与任务栏归属依赖它
    app.setAppUserModelId('com.claudeworkbench.app')
    // Windows 隐藏系统默认菜单栏（与自定义标题栏冲突；macOS 保持原系统菜单）
    Menu.setApplicationMenu(null)
  }
  store = new Store(app.getPath('userData'))
  providers = new ClaudeProviderManager(app.getPath('userData'))
  claudePath = findClaudePath()
  registerIpc()
  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  for (const id of [...runtimes.keys()]) closeRuntime(id)
  terminals.dispose()
  disposeSpeech()
})
