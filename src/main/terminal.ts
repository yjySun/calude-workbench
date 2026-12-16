import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildClaudeEnv } from './claude'
import type {
  TerminalChunk,
  TerminalChunkKind,
  TerminalPatch,
  TerminalScript,
  TerminalState
} from '@shared/types'

/** 每个终端保留的最大输出字符数，超出后丢弃最早的输出 */
const MAX_OUTPUT_CHARS = 300_000
const MAX_SINGLE_CHUNK_CHARS = 32_000
const KILL_GRACE_MS = 1500

export interface TerminalCallbacks {
  onChunk(terminalId: string, chunk: TerminalChunk): void
  onState(patch: TerminalPatch): void
  onCleared(terminalId: string): void
}

interface TerminalSession {
  id: string
  workspaceId: string
  cwd: string
  running: boolean
  command?: string
  exitCode?: number | null
  chunks: TerminalChunk[]
  totalChars: number
  seq: number
  child?: ChildProcess
  stopped?: boolean
  closeTimer?: NodeJS.Timeout
  /** 跨数据块被截断的 ANSI 转义序列缓存 */
  pendingOut: string
  pendingErr: string
  closed?: boolean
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
 * 内置终端：按命令派生独立子进程（无 PTY），流式收集 stdout/stderr。
 * 对 dev server 这类长驻进程提供停止（终止整个进程组）、stdin 输入与日志保留。
 */
export class TerminalManager {
  private sessions = new Map<string, TerminalSession>()

  constructor(private readonly callbacks: TerminalCallbacks) {}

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
      running: false,
      exitCode: null,
      chunks: [],
      totalChars: 0,
      seq: 0,
      pendingOut: '',
      pendingErr: ''
    }
    this.sessions.set(session.id, session)
    return this.snapshot(session)
  }

  run(terminalId: string, rawCommand: string): void {
    const session = this.require(terminalId)
    const command = rawCommand.trim()
    if (!command) return
    if (session.running) throw new Error('当前终端正在执行命令，请先停止或新建终端')
    if (this.handleBuiltin(session, command)) return

    session.command = command
    session.exitCode = null
    session.running = true
    session.stopped = false
    session.pendingOut = ''
    session.pendingErr = ''
    this.appendChunk(session, 'command', command)

    const isWin = process.platform === 'win32'
    const shell = isWin ? process.env.ComSpec || 'cmd.exe' : process.env.SHELL || '/bin/zsh'
    const args = isWin ? ['/d', '/s', '/c', command] : ['-ilc', command]
    const env = buildClaudeEnv()
    if (!env.TERM) env.TERM = 'xterm-256color'
    if (!env.COLORTERM) env.COLORTERM = 'truecolor'
    // 通过管道采集输出时很多 CLI 会关闭颜色，显式开启以便渲染 ANSI 色彩
    if (!env.FORCE_COLOR && !env.NO_COLOR) env.FORCE_COLOR = '1'

    let child: ChildProcess
    try {
      child = spawn(shell, args, {
        cwd: session.cwd,
        env,
        windowsHide: true,
        detached: !isWin,
        stdio: ['pipe', 'pipe', 'pipe']
      })
    } catch (err) {
      session.running = false
      session.exitCode = null
      this.appendChunk(
        session,
        'stderr',
        `启动失败：${err instanceof Error ? err.message : String(err)}\n`
      )
      this.emitState(session)
      return
    }

    session.child = child
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (data: string) => this.handleStreamData(session, 'stdout', data))
    child.stderr?.on('data', (data: string) => this.handleStreamData(session, 'stderr', data))
    child.stdin?.on('error', () => {
      // 进程退出后写入 stdin 会产生 EPIPE，忽略即可
    })

    const finish = (code: number | null, signal: NodeJS.Signals | null, error?: string): void => {
      if (session.closed || session.child !== child) return
      if (session.closeTimer) {
        clearTimeout(session.closeTimer)
        session.closeTimer = undefined
      }
      session.child = undefined
      session.running = false
      session.exitCode = code
      if (session.pendingOut) {
        this.appendChunk(session, 'stdout', session.pendingOut)
        session.pendingOut = ''
      }
      if (session.pendingErr) {
        this.appendChunk(session, 'stderr', session.pendingErr)
        session.pendingErr = ''
      }
      if (error) {
        this.appendChunk(session, 'stderr', `启动失败：${error}\n`)
      } else if (session.stopped) {
        this.appendChunk(session, 'system', '进程已停止')
      } else if (code === 0) {
        this.appendChunk(session, 'system', '进程已退出（退出码 0）')
      } else if (signal) {
        this.appendChunk(session, 'system', `进程已终止（信号 ${signal}）`)
      } else {
        this.appendChunk(session, 'system', `进程已退出（退出码 ${code ?? '未知'}）`)
      }
      session.stopped = false
      this.emitState(session)
    }

    child.on('error', (err) => finish(null, null, err.message))
    child.on('close', (code, signal) => finish(code, signal))
    this.emitState(session)
  }

  input(terminalId: string, data: string): void {
    const session = this.require(terminalId)
    const child = session.child
    if (
      !session.running ||
      !child?.stdin ||
      child.stdin.destroyed ||
      !child.stdin.writable
    ) {
      throw new Error('当前没有正在运行的命令')
    }
    child.stdin.write(data)
    const echo = data.replace(/\r/g, '').replace(/\n$/, '')
    if (echo) this.appendChunk(session, 'stdin', echo)
  }

  stop(terminalId: string): void {
    const session = this.require(terminalId)
    const child = session.child
    if (!child || !session.running || !child.pid) return
    session.stopped = true
    this.killTree(child, false)
    if (session.closeTimer) clearTimeout(session.closeTimer)
    session.closeTimer = setTimeout(() => {
      session.closeTimer = undefined
      if (session.child === child && session.running) this.killTree(child, true)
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
  }

  private destroy(session: TerminalSession): void {
    if (session.closed) return
    session.closed = true
    if (session.closeTimer) {
      clearTimeout(session.closeTimer)
      session.closeTimer = undefined
    }
    const child = session.child
    session.child = undefined
    session.running = false
    if (child) {
      this.killTree(child, true)
      // 被动关闭时不再推送任何事件，渲染层会自行移除该终端
    }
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

  /** 数据块末尾可能截断了 ANSI 转义序列，先缓存起来等下一块拼完整再输出 */
  private handleStreamData(
    session: TerminalSession,
    kind: 'stdout' | 'stderr',
    raw: string
  ): void {
    const key = kind === 'stdout' ? 'pendingOut' : 'pendingErr'
    let text = session[key] + raw
    const incomplete = /\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*)?$/.exec(text)
    if (incomplete && text.length - (incomplete.index ?? 0) <= 64) {
      session[key] = text.slice(incomplete.index ?? 0)
      text = text.slice(0, incomplete.index ?? 0)
    } else {
      session[key] = ''
    }
    if (text) this.appendChunk(session, kind, text)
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

  private killTree(child: ChildProcess, force: boolean): void {
    const pid = child.pid
    if (!pid) return
    if (process.platform === 'win32') {
      try {
        spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore'
        })
      } catch {
        // 忽略
      }
      if (force) {
        try {
          child.kill('SIGKILL')
        } catch {
          // 忽略
        }
      }
      return
    }
    const signal = force ? 'SIGKILL' : 'SIGTERM'
    try {
      // detached 派生的子进程拥有独立进程组，负 PID 可连同 pnpm/vite 等子进程一起终止
      process.kill(-pid, signal)
    } catch {
      try {
        child.kill(signal)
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
