import { app } from 'electron'
import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SpeechStartResult } from '@shared/types'
import type { SpeechBackend, SpeechEventSender } from './types'

interface ActiveSpeechSession {
  token: string
  dir: string
  eventsPath: string
  pid?: number
  stopRequested: boolean
  terminalReceived: boolean
  killTimer: NodeJS.Timeout | null
  firstEventTimer: NodeJS.Timeout | null
  readStream: fs.ReadStream | null
  buffer: string
}

/** macOS 原生语音实现：Swift SpeechHelper.app + FIFO 事件通道，逻辑与原实现保持一致 */
export class MacSpeechBackend implements SpeechBackend {
  private activeSpeech: ActiveSpeechSession | null = null

  constructor(private readonly emit: SpeechEventSender) {}

  start(): SpeechStartResult {
    return this.startSpeechSession()
  }

  stop(): void {
    if (!this.activeSpeech) return
    this.activeSpeech.stopRequested = true
    if (this.activeSpeech.pid) this.stopSpeechProcess(this.activeSpeech)
  }

  dispose(): void {
    const active = this.activeSpeech
    if (!active) return
    active.stopRequested = true
    if (active.pid) {
      try {
        process.kill(active.pid, 'SIGTERM')
      } catch {
        // 进程已退出
      }
    }
    this.cleanupSpeechDir(active.dir)
  }

  private speechHelperBundlePath(): string {
    if (app.isPackaged) return path.join(process.resourcesPath, 'bin', 'SpeechHelper.app')
    return path.join(import.meta.dirname, '../../resources/bin/SpeechHelper.app')
  }

  private cleanupSpeechDir(dir: string): void {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // 忽略清理失败
    }
  }

  private finishSpeechSession(session: ActiveSpeechSession): void {
    if (session.killTimer) {
      clearTimeout(session.killTimer)
      session.killTimer = null
    }
    if (session.firstEventTimer) {
      clearTimeout(session.firstEventTimer)
      session.firstEventTimer = null
    }
    if (this.activeSpeech === session) this.activeSpeech = null
  }

  private stopSpeechProcess(session: ActiveSpeechSession): void {
    if (!session.pid) return
    try {
      process.kill(session.pid, 'SIGTERM')
    } catch {
      return
    }
    if (!session.killTimer) {
      session.killTimer = setTimeout(() => {
        if (session.pid) {
          try {
            process.kill(session.pid, 'SIGKILL')
          } catch {
            // 进程已退出
          }
        }
      }, 10_000)
    }
  }

  private startSpeechSession(): SpeechStartResult {
    if (this.activeSpeech) return { ok: false, error: '已有语音输入正在进行' }
    const bundle = this.speechHelperBundlePath()
    if (!fs.existsSync(bundle)) {
      return { ok: false, error: '未找到语音识别组件，请先运行 pnpm build:speech 构建' }
    }
    let dir: string
    try {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-workbench-speech-'))
    } catch {
      return { ok: false, error: '无法创建语音临时目录' }
    }
    const eventsPath = path.join(dir, 'events.pipe')
    try {
      execFileSync('/usr/bin/mkfifo', [eventsPath])
    } catch {
      this.cleanupSpeechDir(dir)
      return { ok: false, error: '无法创建语音事件通道' }
    }

    const session: ActiveSpeechSession = {
      token: randomUUID(),
      dir,
      eventsPath,
      stopRequested: false,
      terminalReceived: false,
      killTimer: null,
      firstEventTimer: null,
      readStream: null,
      buffer: ''
    }
    this.activeSpeech = session

    const stream = fs.createReadStream(eventsPath)
    session.readStream = stream
    stream.on('data', (chunk) => {
      session.buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      let idx: number
      while ((idx = session.buffer.indexOf('\n')) >= 0) {
        const line = session.buffer.slice(0, idx).trim()
        session.buffer = session.buffer.slice(idx + 1)
        if (line) this.handleSpeechLine(session, line)
      }
    })
    stream.on('error', () => {
      // 关闭/中断时忽略读取错误，由 close 统一收尾
    })
    stream.on('close', () => this.handleSpeechStreamClose(session))

    // 兜底：组件启动后 12 秒内没有任何事件则判定失败
    session.firstEventTimer = setTimeout(() => {
      if (this.activeSpeech === session && !session.terminalReceived) {
        session.terminalReceived = true
        this.emit({
          type: 'error',
          token: session.token,
          error: '语音识别组件启动失败'
        })
        this.finishSpeechSession(session)
        this.cleanupSpeechDir(session.dir)
      }
    }, 12_000)

    execFile(
      '/usr/bin/open',
      ['-n', '-a', bundle, '--args', `--locale=${app.getLocale()}`, `--events=${eventsPath}`],
      () => {
        // 启动失败会通过事件管道或超时兜底反馈
      }
    )

    return { ok: true, token: session.token }
  }

  private handleSpeechLine(session: ActiveSpeechSession, line: string): void {
    let raw: { type?: string; pid?: number; text?: string; error?: string }
    try {
      raw = JSON.parse(line) as { type?: string; pid?: number; text?: string; error?: string }
    } catch {
      return
    }
    if (!raw || typeof raw.type !== 'string') return
    if (session.firstEventTimer) {
      clearTimeout(session.firstEventTimer)
      session.firstEventTimer = null
    }
    const token = session.token

    if (raw.type === 'starting') {
      if (typeof raw.pid === 'number') {
        session.pid = raw.pid
        if (session.stopRequested) this.stopSpeechProcess(session)
      }
      return
    }
    if (raw.type === 'ready') {
      if (typeof raw.pid === 'number') session.pid = raw.pid
      this.emit({ type: 'ready', token })
      return
    }
    if (raw.type === 'partial') {
      this.emit({ type: 'partial', token, text: raw.text ?? '' })
      return
    }
    if (raw.type === 'final') {
      session.terminalReceived = true
      this.emit({ type: 'final', token, text: raw.text ?? '' })
      this.finishSpeechSession(session)
      return
    }
    if (raw.type === 'error') {
      session.terminalReceived = true
      this.emit({
        type: 'error',
        token,
        error: raw.error || '语音识别失败'
      })
      this.finishSpeechSession(session)
    }
  }

  private handleSpeechStreamClose(session: ActiveSpeechSession): void {
    session.readStream = null
    if (!session.terminalReceived) {
      session.terminalReceived = true
      if (!session.stopRequested) {
        this.emit({
          type: 'error',
          token: session.token,
          error: '语音识别组件意外退出'
        })
      }
    }
    this.emit({ type: 'closed', token: session.token })
    this.finishSpeechSession(session)
    this.cleanupSpeechDir(session.dir)
  }
}
