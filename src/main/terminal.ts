import { execFile, spawn as spawnChild } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { spawn as spawnPty, type IPty } from 'node-pty'
import { buildClaudeEnv } from './claude'
import type {
  TerminalChunk,
  TerminalChunkKind,
  TerminalCompletionResult,
  TerminalPatch,
  TerminalScript,
  TerminalState
} from '@shared/types'

/** 每个终端保留的最大输出字符数，超出后丢弃最早的输出（仅影响重开面板的回放） */
const MAX_OUTPUT_CHARS = 1_000_000
const MAX_SINGLE_CHUNK_CHARS = 32_000
const KILL_GRACE_MS = 1500
const DEFAULT_COLS = 120
const DEFAULT_ROWS = 30

export interface TerminalCallbacks {
  onChunk(terminalId: string, chunk: TerminalChunk): void
  onState(patch: TerminalPatch): void
  onCleared(terminalId: string): void
}

interface TerminalSession {
  id: string
  workspaceId: string
  cwd: string
  cols: number
  rows: number
  running: boolean
  command?: string
  exitCode?: number | null
  chunks: TerminalChunk[]
  totalChars: number
  seq: number
  pty?: IPty
  stopped?: boolean
  closeTimer?: NodeJS.Timeout
  closed?: boolean
}

/**
 * GUI 启动的 Electron 进程通常拿不到交互式 shell 的 locale 环境变量，
 * 子进程会退回 C locale，导致 BSD ls 把中文文件名显示成问号。
 * 这里在缺少 UTF-8 locale 时兜底补一个。
 */
function ensureUtf8Locale(env: Record<string, string>): void {
  const effective = env.LC_ALL || env.LC_CTYPE || env.LANG || ''
  if (/utf-?8/i.test(effective)) return
  delete env.LC_ALL
  delete env.LC_CTYPE
  env.LANG = 'en_US.UTF-8'
}

const TOKEN_BREAK = /[\s|;&<>()=]/
const SHELL_BUILTINS = ['cd', 'clear', 'pwd', 'export', 'echo']

/** 光标所在位置是否处于命令名位置（行首、管道/分隔符之后，跳过 FOO=bar 前缀） */
function isCommandPosition(before: string): boolean {
  let rest = before
  let stripped = true
  while (stripped) {
    stripped = false
    const m = /^\s*[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S*)\s+/.exec(rest)
    if (m) {
      rest = rest.slice(m[0].length)
      stripped = true
    }
  }
  const trimmed = rest.trimEnd()
  if (!trimmed) return true
  return /(?:&&|\|\||[|;&(])\s*$/.test(trimmed)
}

function isDirectoryEntry(dir: string, entry: fs.Dirent): boolean {
  if (entry.isDirectory()) return true
  if (!entry.isSymbolicLink()) return false
  try {
    return fs.statSync(path.join(dir, entry.name)).isDirectory()
  } catch {
    return false
  }
}

/** 补全文件 / 目录路径，返回包含已输入前缀和目录尾斜杠的候选 */
function completePath(cwd: string, token: string): string[] {
  if (token === '~') return ['~/']
  const sepIdx = Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\'))
  const displayPrefix = sepIdx >= 0 ? token.slice(0, sepIdx + 1) : ''
  const base = sepIdx >= 0 ? token.slice(sepIdx + 1) : token
  const rawDir = sepIdx >= 0 ? token.slice(0, sepIdx) : ''
  let dir: string
  if (sepIdx < 0) dir = cwd
  else if (rawDir === '') dir = path.parse(cwd).root || '/'
  else if (rawDir === '~') dir = os.homedir()
  else if (rawDir.startsWith('~/') || rawDir.startsWith('~\\')) {
    dir = path.join(os.homedir(), rawDir.slice(2))
  } else if (path.isAbsolute(rawDir)) dir = rawDir
  else dir = path.resolve(cwd, rawDir)

  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const out: string[] = []
  for (const entry of entries) {
    if (!entry.name.startsWith(base)) continue
    if (!base.startsWith('.') && entry.name.startsWith('.')) continue
    const suffix = isDirectoryEntry(dir, entry) ? '/' : ''
    out.push(`${displayPrefix}${entry.name}${suffix}`)
  }
  return out.sort((a, b) => a.localeCompare(b))
}

/** 补全 PATH 中的可执行命令及常见 shell 内建命令 */
function completeCommand(token: string): string[] {
  const results = new Set<string>()
  for (const builtin of SHELL_BUILTINS) {
    if (builtin.startsWith(token)) results.add(builtin)
  }
  const env = buildClaudeEnv()
  const pathVar = env.PATH || ''
  const seenDirs = new Set<string>()
  for (const dir of pathVar.split(path.delimiter)) {
    if (!dir || seenDirs.has(dir)) continue
    seenDirs.add(dir)
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.name.startsWith(token)) continue
      if (!token.startsWith('.') && entry.name.startsWith('.')) continue
      try {
        const stat = fs.statSync(path.join(dir, entry.name))
        if (!stat.isFile()) continue
        if (process.platform !== 'win32' && (stat.mode & 0o111) === 0) continue
        results.add(entry.name)
      } catch {
        // 忽略无权限或已消失的文件
      }
    }
  }
  return [...results].sort((a, b) => a.localeCompare(b))
}

// ---- 交互式 shell 启动环境缓存 ----
// 每条命令都执行 `zsh -ilc` 会反复加载 ~/.zshrc（nvm、compinit 等常耗时近 1 秒）。
// 这里启动时从交互式登录 shell 抓一次环境变量、alias 和函数快照，之后命令用
// `zsh -ic` + 临时 ZDOTDIR 加载这份精简快照，启动耗时降到几十毫秒。
interface ShellInitCache {
  dir: string
  env: Record<string, string>
}

const ENV_START = '__CW_ENV_START__'
const ENV_END = '__CW_ENV_END__'
const DOTFILES_END = '__CW_DOTFILES_END__'

function isZsh(shell: string): boolean {
  return path.basename(shell).toLowerCase() === 'zsh'
}

function buildZshInitCache(shell: string): Promise<ShellInitCache | null> {
  return new Promise((resolve) => {
    const env = buildClaudeEnv()
    ensureUtf8Locale(env)
    const script = [
      `print -rn -- '${ENV_START}'`,
      'env -0',
      `print -rn -- '${ENV_END}'`,
      'echo',
      'alias -L',
      'typeset -f',
      'echo',
      `print -rn -- '${DOTFILES_END}'`
    ].join('; ')
    execFile(
      shell,
      ['-ilc', script],
      { env, encoding: 'utf8', timeout: 15000, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout) => {
        if (err || typeof stdout !== 'string') {
          resolve(null)
          return
        }
        const envStart = stdout.indexOf(ENV_START)
        const envEnd = stdout.indexOf(ENV_END, envStart + ENV_START.length)
        const dotEnd = stdout.indexOf(DOTFILES_END, envEnd + ENV_END.length)
        if (envStart < 0 || envEnd < 0 || dotEnd < 0) {
          resolve(null)
          return
        }
        const capturedEnv: Record<string, string> = {}
        for (const item of stdout.slice(envStart + ENV_START.length, envEnd).split('\0')) {
          const eq = item.indexOf('=')
          if (eq <= 0) continue
          capturedEnv[item.slice(0, eq)] = item.slice(eq + 1)
        }
        const dotfiles = stdout.slice(envEnd + ENV_END.length, dotEnd).trim()
        let dir: string
        try {
          dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-workbench-shell-'))
          fs.writeFileSync(
            path.join(dir, '.zshrc'),
            `# generated by Claude Workbench\n${dotfiles}\nunset ZDOTDIR\n`,
            'utf8'
          )
        } catch {
          resolve(null)
          return
        }
        resolve({ dir, env: capturedEnv })
      }
    )
  })
}

function stripQuotes(value: string): string {
  const trimmed = value.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

/**
 * node-pty 在 macOS / Linux 通过 spawn-helper 启动子进程，部分包管理器（如 pnpm）
 * 解包后可能丢失可执行位，这里在启动前兜底补上。
 */
function ensureSpawnHelperExecutable(): void {
  if (process.platform === 'win32') return
  try {
    const require = createRequire(import.meta.url)
    let pkgDir = path.dirname(require.resolve('node-pty/package.json'))
    // 打包后 node-pty 位于 app.asar.unpacked
    pkgDir = pkgDir.replace('app.asar', 'app.asar.unpacked')
    const candidates = [
      path.join(pkgDir, 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper'),
      path.join(pkgDir, 'build', 'Release', 'spawn-helper')
    ]
    for (const file of candidates) {
      try {
        const stat = fs.statSync(file)
        if ((stat.mode & 0o111) === 0) fs.chmodSync(file, 0o755)
      } catch {
        // 文件不存在则尝试下一个
      }
    }
  } catch {
    // 找不到 node-pty 包目录时忽略，让 spawn 自己报错
  }
}

/**
 * 内置终端：基于 node-pty 派生真正的 TTY 进程，输出以原始字节流返回给渲染层，
 * 由 xterm.js 负责渲染（支持 ANSI 色彩、光标定位、备用屏幕缓冲与 Turbo 等交互式 TUI）。
 */
export class TerminalManager {
  private sessions = new Map<string, TerminalSession>()
  private shellInit: ShellInitCache | null = null
  private shellInitPromise: Promise<ShellInitCache | null> | null = null

  constructor(private readonly callbacks: TerminalCallbacks) {
    ensureSpawnHelperExecutable()
    void this.warmShellInit()
  }

  /** 提前构建交互式 shell 快照，避免第一条命令等待 */
  private warmShellInit(): Promise<ShellInitCache | null> {
    if (this.shellInitPromise) return this.shellInitPromise
    if (process.platform === 'win32') {
      this.shellInitPromise = Promise.resolve(null)
      return this.shellInitPromise
    }
    const shell = process.env.SHELL || '/bin/zsh'
    if (!isZsh(shell)) {
      this.shellInitPromise = Promise.resolve(null)
      return this.shellInitPromise
    }
    this.shellInitPromise = buildZshInitCache(shell).then((cache) => {
      this.shellInit = cache
      if (!cache) this.shellInitPromise = null
      return cache
    })
    return this.shellInitPromise
  }

  list(workspaceId: string): TerminalState[] {
    return [...this.sessions.values()]
      .filter((session) => session.workspaceId === workspaceId)
      .map((session) => this.snapshot(session))
  }

  create(workspaceId: string, workspacePath: string): TerminalState {
    const session: TerminalSession = {
      id: randomUUID(),
      workspaceId,
      cwd: workspacePath,
      cols: DEFAULT_COLS,
      rows: DEFAULT_ROWS,
      running: false,
      exitCode: null,
      chunks: [],
      totalChars: 0,
      seq: 0
    }
    this.sessions.set(session.id, session)
    return this.snapshot(session)
  }

  async run(terminalId: string, rawCommand: string): Promise<void> {
    const session = this.require(terminalId)
    const command = rawCommand.trim()
    if (!command) return
    if (session.running) throw new Error('当前终端正在执行命令，请先停止或新建终端')
    if (this.handleBuiltin(session, command)) return

    session.command = command
    session.exitCode = null
    session.running = true
    session.stopped = false
    this.appendChunk(session, 'command', command)

    const isWin = process.platform === 'win32'
    const shell = isWin ? process.env.ComSpec || 'cmd.exe' : process.env.SHELL || '/bin/zsh'
    const init = isWin ? null : await this.warmShellInit()
    if (session.closed) return
    if (!session.running || session.stopped) {
      session.running = false
      session.stopped = false
      this.emitState(session)
      return
    }

    let args: string[]
    const env = buildClaudeEnv()
    if (!isWin) ensureUtf8Locale(env)
    if (init) {
      const basePath = env.PATH || ''
      const initPath = init.env.PATH || ''
      Object.assign(env, init.env)
      env.PATH = [
        ...new Set(
          [...initPath.split(path.delimiter), ...basePath.split(path.delimiter)].filter(Boolean)
        )
      ].join(path.delimiter)
      env.ZDOTDIR = init.dir
      delete env.PWD
      delete env.OLDPWD
      ensureUtf8Locale(env)
      args = ['-ic', command]
    } else {
      args = isWin ? ['/d', '/s', '/c', command] : ['-ilc', command]
    }
    if (!env.TERM) env.TERM = 'xterm-256color'
    if (!env.COLORTERM) env.COLORTERM = 'truecolor'

    let proc: IPty
    try {
      proc = spawnPty(shell, args, {
        name: 'xterm-256color',
        cols: session.cols,
        rows: session.rows,
        cwd: session.cwd,
        env,
        encoding: 'utf8',
        useConpty: isWin
      })
    } catch (err) {
      session.running = false
      session.exitCode = null
      this.appendChunk(
        session,
        'stderr',
        `启动失败：${err instanceof Error ? err.message : String(err)}\r\n`
      )
      this.emitState(session)
      return
    }

    session.pty = proc

    const finish = (exitCode: number, signal: number | undefined, error?: string): void => {
      if (session.closed || session.pty !== proc) return
      if (session.closeTimer) {
        clearTimeout(session.closeTimer)
        session.closeTimer = undefined
      }
      session.pty = undefined
      session.running = false
      session.exitCode = exitCode
      if (error) {
        this.appendChunk(session, 'stderr', `终端错误：${error}\r\n`)
      } else if (session.stopped) {
        this.appendChunk(session, 'system', '进程已停止')
      } else if (signal && signal !== 0) {
        this.appendChunk(session, 'system', `进程已终止（信号 ${signal}）`)
      } else if (exitCode !== 0) {
        this.appendChunk(session, 'system', `进程已退出（退出码 ${exitCode}）`)
      }
      session.stopped = false
      this.emitState(session)
    }

    proc.onData((data) => this.appendChunk(session, 'stdout', data))
    proc.onExit(({ exitCode, signal }) => finish(exitCode, signal))
    this.emitState(session)
  }

  /** 计算输入框当前光标处的 Tab 补全候选 */
  complete(terminalId: string, input: string, cursor: number): TerminalCompletionResult {
    const session = this.require(terminalId)
    const text = typeof input === 'string' ? input : ''
    const pos = Math.max(
      0,
      Math.min(Number.isFinite(cursor) ? Math.trunc(cursor) : text.length, text.length)
    )
    let start = pos
    while (start > 0 && !TOKEN_BREAK.test(text[start - 1])) start--
    const before = text.slice(0, start)
    const raw = text.slice(start, pos)
    let quote = ''
    let token = raw
    if (token.startsWith('"') || token.startsWith("'")) {
      quote = token[0]
      token = token.slice(1)
    }

    const pathLike =
      token.includes('/') ||
      token.includes('\\') ||
      token.startsWith('~') ||
      token.startsWith('.')
    let names: string[]
    if (pathLike) {
      names = completePath(session.cwd, token)
    } else if (isCommandPosition(before)) {
      names = completeCommand(token)
      if (names.length === 0) names = completePath(session.cwd, token)
    } else {
      names = completePath(session.cwd, token)
    }

    const seen = new Set<string>()
    const candidates: string[] = []
    for (const name of names) {
      const candidate = quote ? `${quote}${name}` : name
      if (seen.has(candidate)) continue
      seen.add(candidate)
      candidates.push(candidate)
    }
    return { start, end: pos, candidates }
  }

  input(terminalId: string, data: string): void {
    const session = this.require(terminalId)
    const proc = session.pty
    if (!session.running || !proc) throw new Error('当前没有正在运行的命令')
    // TTY 本身会回显输入，无需额外追加 echo 块
    proc.write(data)
  }

  resize(terminalId: string, cols: number, rows: number): void {
    const session = this.require(terminalId)
    if (!Number.isFinite(cols) || !Number.isFinite(rows)) return
    const nextCols = Math.max(20, Math.min(500, Math.round(cols)))
    const nextRows = Math.max(5, Math.min(200, Math.round(rows)))
    if (session.cols === nextCols && session.rows === nextRows) return
    session.cols = nextCols
    session.rows = nextRows
    if (session.pty) {
      try {
        session.pty.resize(nextCols, nextRows)
      } catch {
        // 进程可能刚好退出，忽略
      }
    }
  }

  stop(terminalId: string): void {
    const session = this.require(terminalId)
    const proc = session.pty
    if (!proc || !session.running) return
    session.stopped = true
    this.killTree(proc, false)
    if (session.closeTimer) clearTimeout(session.closeTimer)
    session.closeTimer = setTimeout(() => {
      session.closeTimer = undefined
      if (session.pty === proc && session.running) this.killTree(proc, true)
    }, KILL_GRACE_MS)
  }

  clear(terminalId: string): void {
    const session = this.require(terminalId)
    session.chunks = []
    session.totalChars = 0
    this.callbacks.onCleared(session.id)
  }

  close(terminalId: string): void {
    const session = this.sessions.get(terminalId)
    if (!session) return
    this.destroy(session)
  }

  closeWorkspace(workspaceId: string): void {
    for (const session of [...this.sessions.values()]) {
      if (session.workspaceId === workspaceId) this.destroy(session)
    }
  }

  dispose(): void {
    for (const session of [...this.sessions.values()]) this.destroy(session)
    if (this.shellInit) {
      try {
        fs.rmSync(this.shellInit.dir, { recursive: true, force: true })
      } catch {
        // 忽略清理失败
      }
      this.shellInit = null
    }
  }

  private destroy(session: TerminalSession): void {
    if (session.closed) return
    session.closed = true
    if (session.closeTimer) {
      clearTimeout(session.closeTimer)
      session.closeTimer = undefined
    }
    const proc = session.pty
    session.pty = undefined
    session.running = false
    if (proc) this.killTree(proc, true)
    this.sessions.delete(session.id)
  }

  private require(terminalId: string): TerminalSession {
    const session = this.sessions.get(terminalId)
    if (!session) throw new Error('终端不存在')
    return session
  }

  private snapshot(session: TerminalSession): TerminalState {
    return {
      id: session.id,
      workspaceId: session.workspaceId,
      cwd: session.cwd,
      running: session.running,
      command: session.command,
      exitCode: session.exitCode,
      chunks: session.chunks.map((chunk) => ({ ...chunk }))
    }
  }

  private emitState(session: TerminalSession): void {
    if (session.closed) return
    this.callbacks.onState({
      terminalId: session.id,
      running: session.running,
      cwd: session.cwd,
      command: session.command,
      exitCode: session.exitCode
    })
  }

  private appendChunk(session: TerminalSession, kind: TerminalChunkKind, raw: string): void {
    if (!raw || session.closed) return
    let rest = raw
    while (rest.length > 0) {
      const piece =
        rest.length > MAX_SINGLE_CHUNK_CHARS ? rest.slice(0, MAX_SINGLE_CHUNK_CHARS) : rest
      rest = rest.slice(piece.length)
      const chunk: TerminalChunk = { id: ++session.seq, kind, text: piece }
      session.chunks.push(chunk)
      session.totalChars += piece.length
      this.trimOutput(session)
      this.callbacks.onChunk(session.id, chunk)
    }
  }

  private trimOutput(session: TerminalSession): void {
    while (session.totalChars > MAX_OUTPUT_CHARS && session.chunks.length > 1) {
      const removed = session.chunks.shift()
      if (!removed) break
      session.totalChars -= removed.text.length
    }
    if (session.chunks.length === 1 && session.totalChars > MAX_OUTPUT_CHARS) {
      const only = session.chunks[0]
      const keep = only.text.slice(only.text.length - MAX_OUTPUT_CHARS)
      session.totalChars -= only.text.length - keep.length
      only.text = keep
    }
  }

  private handleBuiltin(session: TerminalSession, command: string): boolean {
    if (command === 'clear' || command === 'cls') {
      session.chunks = []
      session.totalChars = 0
      session.command = command
      session.exitCode = 0
      this.callbacks.onCleared(session.id)
      this.emitState(session)
      return true
    }
    const cdMatch = /^cd(?:\s+([\s\S]+))?$/.exec(command)
    if (!cdMatch) return false
    // 含 shell 操作符（如 cd src && pnpm test）时交给 shell 执行，避免误判为路径
    if (/(?:&&|\|\||[;|&<>$`])/.test(command)) return false
    let target = stripQuotes(cdMatch[1] ?? '')
    if (target === '~') target = os.homedir()
    else if (target.startsWith('~/') || target.startsWith('~\\')) {
      target = path.join(os.homedir(), target.slice(2))
    }
    const next = target ? path.resolve(session.cwd, target) : os.homedir()
    this.appendChunk(session, 'command', command)
    let isDir = false
    try {
      isDir = fs.statSync(next).isDirectory()
    } catch {
      isDir = false
    }
    if (!isDir) {
      this.appendChunk(session, 'system', `目录不存在：${next}`)
    } else {
      session.cwd = next
      session.command = command
      session.exitCode = 0
      this.appendChunk(session, 'system', `当前目录：${next}`)
    }
    this.emitState(session)
    return true
  }

  private killTree(proc: IPty, force: boolean): void {
    const pid = proc.pid
    if (!pid) return
    if (process.platform === 'win32') {
      try {
        spawnChild('taskkill', ['/pid', String(pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore'
        })
      } catch {
        // 忽略
      }
      try {
        proc.kill()
      } catch {
        // 忽略
      }
      return
    }
    const signal = force ? 'SIGKILL' : 'SIGTERM'
    try {
      // PTY 子进程是独立会话的进程组组长，负 PID 可连同 pnpm/vite 等子进程一起终止
      process.kill(-pid, signal)
    } catch {
      try {
        proc.kill(signal)
      } catch {
        // 忽略
      }
    }
  }
}

const SCRIPT_PRIORITY = ['dev', 'start', 'serve', 'preview', 'build', 'test']

function scriptRank(name: string): number {
  const idx = SCRIPT_PRIORITY.indexOf(name)
  return idx >= 0 ? idx : SCRIPT_PRIORITY.length
}

/** 读取工作区 package.json 中的 scripts，并推断包管理器 */
export function readTerminalScripts(workspacePath: string): TerminalScript[] {
  try {
    const raw = fs.readFileSync(path.join(workspacePath, 'package.json'), 'utf8')
    const pkg = JSON.parse(raw) as {
      scripts?: Record<string, unknown>
      packageManager?: string
    }
    const scripts = pkg.scripts ?? {}
    const names = Object.keys(scripts).filter((name) => typeof scripts[name] === 'string')
    if (names.length === 0) return []

    let packageManager = 'npm'
    if (typeof pkg.packageManager === 'string' && pkg.packageManager) {
      const parsed = pkg.packageManager.split('@')[0]
      if (['pnpm', 'yarn', 'bun', 'npm'].includes(parsed)) packageManager = parsed
    } else {
      const has = (file: string) => fs.existsSync(path.join(workspacePath, file))
      if (has('pnpm-lock.yaml') || has('pnpm-workspace.yaml')) packageManager = 'pnpm'
      else if (has('yarn.lock')) packageManager = 'yarn'
      else if (has('bun.lockb') || has('bun.lock')) packageManager = 'bun'
    }

    return names
      .sort((a, b) => scriptRank(a) - scriptRank(b) || a.localeCompare(b))
      .slice(0, 12)
      .map((name) => ({
        name,
        command: `${packageManager} run ${name}`,
        packageManager
      }))
  } catch {
    return []
  }
}
