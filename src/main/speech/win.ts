import { app } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SpeechStartResult } from '@shared/types'
import type { SpeechBackend, SpeechEventSender } from './types'

const SAMPLE_RATE = 16_000
const BYTES_PER_SAMPLE = 2
const FRAME_MS = 30
const FRAME_BYTES = (SAMPLE_RATE * FRAME_MS) / 1000 * BYTES_PER_SAMPLE
/** 归一化 RMS 阈值（约 -36 dBFS），高于此值视为说话 */
const SILENCE_RMS = 0.015
const SILENCE_HANGOVER_MS = 600
const MIN_SEGMENT_BYTES = (SAMPLE_RATE * 0.3) * BYTES_PER_SAMPLE
const MAX_SEGMENT_BYTES = SAMPLE_RATE * 10 * BYTES_PER_SAMPLE
const MIN_PARTIAL_BYTES = (SAMPLE_RATE * 0.4) * BYTES_PER_SAMPLE
const TRAILING_SILENCE_KEEP_BYTES = (SAMPLE_RATE * 0.2) * BYTES_PER_SAMPLE
const MAX_RECORDING_MS = 120_000
const FIRST_AUDIO_TIMEOUT_MS = 12_000
const PARTIAL_INTERVAL_MS = 800
const JOB_TIMEOUT_MS = 30_000
const STOP_TIMEOUT_MS = 15_000

interface WhisperJob {
  kind: 'final' | 'partial'
  pcm: Buffer
  version: number
  child?: ChildProcess
}

interface TranscribeResult {
  ok: boolean
  text?: string
  error?: string
}

interface WinSpeechSession {
  token: string
  dir: string
  language: string
  readySent: boolean
  stopping: boolean
  finished: boolean
  finalizedTexts: string[]
  activePartialText: string
  lastEmittedPartial: string
  /** VAD / 分段状态 */
  incoming: Buffer
  segmentParts: Buffer[]
  segmentBytes: number
  trailingSilenceBytes: number
  silenceMs: number
  hasVoice: boolean
  segmentVersion: number
  /** 转写队列 */
  queue: WhisperJob[]
  runningJob: WhisperJob | null
  partialInFlight: boolean
  lastError: string | null
  firstAudioTimer: NodeJS.Timeout | null
  maxDurationTimer: NodeJS.Timeout | null
  partialTimer: NodeJS.Timeout | null
  stopTimer: NodeJS.Timeout | null
}

/**
 * Windows 本地语音实现：渲染进程采集 16k 单声道 PCM16 送入主进程，
 * 主进程做能量 VAD 分段，调用 whisper.cpp 定稿段落并定时重跑活动段输出 partial。
 */
export class WinSpeechBackend implements SpeechBackend {
  private session: WinSpeechSession | null = null
  private jobSeq = 0

  constructor(private readonly emit: SpeechEventSender) {}

  start(): SpeechStartResult {
    if (this.session) return { ok: false, error: '已有语音输入正在进行' }
    const assets = this.resolveAssets()
    if (!fs.existsSync(assets.exe) || !fs.existsSync(assets.model)) {
      return {
        ok: false,
        error: '未找到本地语音识别资源，请先运行 pnpm fetch:whisper:win 准备语音模型'
      }
    }
    let dir: string
    try {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-workbench-speech-'))
    } catch {
      return { ok: false, error: '无法创建语音临时目录' }
    }

    const session: WinSpeechSession = {
      token: randomUUID(),
      dir,
      language: resolveLanguage(),
      readySent: false,
      stopping: false,
      finished: false,
      finalizedTexts: [],
      activePartialText: '',
      lastEmittedPartial: '',
      incoming: Buffer.alloc(0),
      segmentParts: [],
      segmentBytes: 0,
      trailingSilenceBytes: 0,
      silenceMs: 0,
      hasVoice: false,
      segmentVersion: 0,
      queue: [],
      runningJob: null,
      partialInFlight: false,
      lastError: null,
      firstAudioTimer: null,
      maxDurationTimer: null,
      partialTimer: null,
      stopTimer: null
    }
    this.session = session

    session.firstAudioTimer = setTimeout(() => {
      if (this.session === session && !session.readySent && !session.finished) {
        this.failSession(session, '未检测到麦克风音频输入')
      }
    }, FIRST_AUDIO_TIMEOUT_MS)
    session.maxDurationTimer = setTimeout(() => {
      if (this.session === session) this.requestStop(session)
    }, MAX_RECORDING_MS)
    session.partialTimer = setInterval(() => this.schedulePartial(session), PARTIAL_INTERVAL_MS)

    return { ok: true, token: session.token }
  }

  stop(): void {
    const session = this.session
    if (session) this.requestStop(session)
  }

  handleAudio(token: string, pcm: Uint8Array): void {
    const session = this.session
    if (!session || session.token !== token || session.finished || session.stopping) return
    if (!(pcm instanceof Uint8Array) || pcm.byteLength === 0) return

    if (!session.readySent) {
      session.readySent = true
      if (session.firstAudioTimer) {
        clearTimeout(session.firstAudioTimer)
        session.firstAudioTimer = null
      }
      this.emit({ type: 'ready', token })
    }

    const chunk = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)
    session.incoming = session.incoming.length > 0 ? Buffer.concat([session.incoming, chunk]) : chunk
    let offset = 0
    while (session.incoming.length - offset >= FRAME_BYTES && !session.finished) {
      this.processFrame(session, session.incoming.subarray(offset, offset + FRAME_BYTES))
      offset += FRAME_BYTES
    }
    if (offset > 0) session.incoming = Buffer.from(session.incoming.subarray(offset))
  }

  handleAudioEnd(token: string): void {
    const session = this.session
    if (session && session.token === token) this.requestStop(session)
  }

  dispose(): void {
    const session = this.session
    if (!session) return
    this.clearTimers(session)
    this.killRunningJob(session)
    session.finished = true
    session.queue = []
    this.cleanupSession(session)
  }

  private resolveAssets(): { exe: string; model: string } {
    const root = app.isPackaged
      ? path.join(process.resourcesPath, 'whisper', 'win-x64')
      : path.join(import.meta.dirname, '../../resources/whisper/win-x64')
    const exeCandidates = [path.join(root, 'whisper-cli.exe'), path.join(root, 'main.exe')]
    const exe = exeCandidates.find((candidate) => fs.existsSync(candidate)) ?? exeCandidates[0]
    const model = path.join(root, 'models', 'ggml-small-q5_1.bin')
    return { exe, model }
  }

  private clearTimers(session: WinSpeechSession): void {
    if (session.firstAudioTimer) {
      clearTimeout(session.firstAudioTimer)
      session.firstAudioTimer = null
    }
    if (session.maxDurationTimer) {
      clearTimeout(session.maxDurationTimer)
      session.maxDurationTimer = null
    }
    if (session.partialTimer) {
      clearInterval(session.partialTimer)
      session.partialTimer = null
    }
    if (session.stopTimer) {
      clearTimeout(session.stopTimer)
      session.stopTimer = null
    }
  }

  private cleanupSession(session: WinSpeechSession): void {
    if (this.session === session) this.session = null
    try {
      fs.rmSync(session.dir, { recursive: true, force: true })
    } catch {
      // 忽略清理失败
    }
  }

  private failSession(session: WinSpeechSession, message: string): void {
    if (session.finished) return
    session.finished = true
    this.clearTimers(session)
    this.killRunningJob(session)
    session.queue = []
    this.emit({ type: 'error', token: session.token, error: message })
    this.emit({ type: 'closed', token: session.token })
    this.cleanupSession(session)
  }

  private processFrame(session: WinSpeechSession, frame: Buffer): void {
    if (session.stopping || session.finished) return
    const voiced = frameRms(frame) >= SILENCE_RMS
    if (!voiced) {
      if (!session.hasVoice) return
      session.segmentParts.push(Buffer.from(frame))
      session.segmentBytes += frame.length
      session.trailingSilenceBytes += frame.length
      session.silenceMs += FRAME_MS
      if (session.silenceMs >= SILENCE_HANGOVER_MS) this.closeSegment(session)
      return
    }
    session.segmentParts.push(Buffer.from(frame))
    session.segmentBytes += frame.length
    session.hasVoice = true
    session.silenceMs = 0
    session.trailingSilenceBytes = 0
    if (session.segmentBytes >= MAX_SEGMENT_BYTES) this.closeSegment(session)
  }

  private snapshotActiveSegment(session: WinSpeechSession): Buffer | null {
    if (session.segmentParts.length === 0) return null
    const trim = Math.max(0, session.trailingSilenceBytes - TRAILING_SILENCE_KEEP_BYTES)
    const totalBytes = session.segmentBytes - trim
    if (totalBytes <= 0) return null
    const full = Buffer.concat(session.segmentParts, session.segmentBytes)
    return Buffer.from(full.subarray(0, totalBytes))
  }

  private closeSegment(session: WinSpeechSession): void {
    const pcm = session.hasVoice ? this.snapshotActiveSegment(session) : null
    session.segmentParts = []
    session.segmentBytes = 0
    session.trailingSilenceBytes = 0
    session.silenceMs = 0
    session.hasVoice = false
    session.segmentVersion += 1
    session.activePartialText = ''

    // 作废旧活动段的待执行 partial，避免无谓等待
    session.queue = session.queue.filter((job) => job.kind === 'final')
    if (session.runningJob?.kind !== 'partial') session.partialInFlight = false

    if (!pcm || pcm.length < MIN_SEGMENT_BYTES) {
      this.pump(session)
      return
    }
    session.queue.push({ kind: 'final', pcm, version: session.segmentVersion })
    this.pump(session)
  }

  private schedulePartial(session: WinSpeechSession): void {
    if (this.session !== session || session.stopping || session.finished) return
    if (!session.hasVoice || session.partialInFlight) return
    if (session.runningJob || session.queue.length > 0) return
    const pcm = this.snapshotActiveSegment(session)
    if (!pcm || pcm.length < MIN_PARTIAL_BYTES) return
    session.partialInFlight = true
    session.queue.push({ kind: 'partial', pcm, version: session.segmentVersion })
    this.pump(session)
  }

  private emitPartial(session: WinSpeechSession): void {
    if (session.stopping || session.finished) return
    const text = joinTextParts([...session.finalizedTexts, session.activePartialText])
    if (text === session.lastEmittedPartial) return
    session.lastEmittedPartial = text
    this.emit({ type: 'partial', token: session.token, text })
  }

  private requestStop(session: WinSpeechSession): void {
    if (this.session !== session || session.stopping || session.finished) return
    session.stopping = true
    this.clearTimers(session)
    session.stopTimer = setTimeout(() => this.completeFinal(session, true), STOP_TIMEOUT_MS)
    session.queue = session.queue.filter((job) => job.kind === 'final')
    session.partialInFlight = false
    if (session.runningJob?.kind === 'partial') this.killRunningJob(session)
    this.closeSegment(session)
    this.pump(session)
    this.maybeComplete(session)
  }

  private pump(session: WinSpeechSession): void {
    if (this.session !== session || session.finished) return
    if (session.runningJob) return
    const job = session.queue.shift()
    if (!job) {
      this.maybeComplete(session)
      return
    }
    session.runningJob = job
    void this.transcribe(session, job).then((result) => {
      if (session.runningJob === job) session.runningJob = null
      if (this.session !== session || session.finished) return
      if (job.kind === 'partial') {
        session.partialInFlight = false
        if (result.ok && !session.stopping && job.version === session.segmentVersion) {
          session.activePartialText = (result.text ?? '').trim()
          this.emitPartial(session)
        }
      } else {
        if (result.ok) {
          const text = (result.text ?? '').trim()
          if (text) session.finalizedTexts.push(text)
        } else if (result.error) {
          session.lastError = result.error
        }
        if (!session.stopping) this.emitPartial(session)
      }
      this.pump(session)
    })
  }

  private maybeComplete(session: WinSpeechSession): void {
    if (this.session !== session || session.finished || !session.stopping) return
    if (session.runningJob || session.queue.length > 0) return
    this.completeFinal(session, false)
  }

  private completeFinal(session: WinSpeechSession, timedOut: boolean): void {
    if (session.finished) return
    session.finished = true
    this.clearTimers(session)
    this.killRunningJob(session)
    session.queue = []
    if (timedOut && session.activePartialText) {
      session.finalizedTexts.push(session.activePartialText)
    }
    const text = joinTextParts(session.finalizedTexts)
    if (!text && session.lastError) {
      this.emit({ type: 'error', token: session.token, error: session.lastError })
    } else {
      this.emit({ type: 'final', token: session.token, text })
    }
    this.emit({ type: 'closed', token: session.token })
    this.cleanupSession(session)
  }

  private killRunningJob(session: WinSpeechSession): void {
    const child = session.runningJob?.child
    if (!child) return
    const pid = child.pid
    try {
      child.kill()
    } catch {
      // 进程已退出
    }
    if (pid) {
      const killer = setTimeout(() => {
        try {
          const proc = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore'
          })
          proc.on('error', () => {})
          proc.unref()
        } catch {
          // 忽略兜底清理失败
        }
      }, 2000)
      killer.unref()
      child.once('exit', () => clearTimeout(killer))
    }
  }

  private transcribe(session: WinSpeechSession, job: WhisperJob): Promise<TranscribeResult> {
    return new Promise((resolve) => {
      const assets = this.resolveAssets()
      const seq = ++this.jobSeq
      const wavPath = path.join(session.dir, `${job.kind}-${seq}.wav`)
      const outBase = path.join(session.dir, `${job.kind}-${seq}.out`)
      try {
        fs.writeFileSync(wavPath, buildWav(job.pcm))
      } catch {
        resolve({ ok: false, error: '无法写入临时音频文件' })
        return
      }

      const threads = Math.max(2, Math.min(8, (os.availableParallelism?.() ?? os.cpus().length) - 1))
      const args = [
        '--model',
        assets.model,
        '--file',
        wavPath,
        '--language',
        session.language,
        '--no-timestamps',
        '--no-prints',
        '--output-json',
        '--output-file',
        outBase,
        '--threads',
        String(threads)
      ]

      let child: ChildProcess
      try {
        child = spawn(assets.exe, args, {
          windowsHide: true,
          stdio: ['ignore', 'ignore', 'pipe']
        })
      } catch {
        resolve({ ok: false, error: '无法启动语音识别组件' })
        return
      }
      job.child = child

      let settled = false
      const finish = (result: TranscribeResult): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        job.child = undefined
        try {
          fs.rmSync(wavPath, { force: true })
          fs.rmSync(`${outBase}.json`, { force: true })
        } catch {
          // 忽略清理失败
        }
        resolve(result)
      }

      const timer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          // 进程已退出
        }
        finish({ ok: false, error: '语音识别超时' })
      }, JOB_TIMEOUT_MS)

      child.stderr?.on('data', () => {
        // 丢弃 whisper 的进度输出，结果从 JSON 文件读取
      })
      child.on('error', () => finish({ ok: false, error: '无法启动语音识别组件' }))
      child.on('close', (code) => {
        try {
          const parsed = JSON.parse(fs.readFileSync(`${outBase}.json`, 'utf8')) as {
            transcription?: Array<{ text?: string }>
          }
          const parts = Array.isArray(parsed.transcription) ? parsed.transcription : []
          const text = parts
            .map((item) => (typeof item?.text === 'string' ? item.text : ''))
            .join('')
            .trim()
          finish({ ok: true, text })
        } catch {
          finish({ ok: false, error: code === 0 ? '语音识别结果解析失败' : '语音识别失败' })
        }
      })
    })
  }
}

function resolveLanguage(): string {
  const locale = app.getLocale().toLowerCase()
  if (locale.startsWith('zh')) return 'zh'
  if (locale.startsWith('en')) return 'en'
  if (locale.startsWith('ja')) return 'ja'
  if (locale.startsWith('ko')) return 'ko'
  return 'auto'
}

function frameRms(frame: Buffer): number {
  const samples = Math.floor(frame.length / 2)
  if (samples <= 0) return 0
  let sum = 0
  for (let i = 0; i < samples; i++) {
    const value = frame.readInt16LE(i * 2) / 32768
    sum += value * value
  }
  return Math.sqrt(sum / samples)
}

const CJK_RE = /[　-鿿＀-￯]/

/** 拼接识别文本：CJK 直接相接，拉丁文本之间补空格 */
function joinTextParts(parts: string[]): string {
  let out = ''
  for (const raw of parts) {
    const part = raw.trim()
    if (!part) continue
    if (!out) {
      out = part
      continue
    }
    const prev = out[out.length - 1]
    const next = part[0]
    out += CJK_RE.test(prev) || CJK_RE.test(next) ? part : ` ${part}`
  }
  return out
}

function buildWav(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44)
  const dataSize = pcm.length
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + dataSize, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(SAMPLE_RATE, 24)
  header.writeUInt32LE(SAMPLE_RATE * BYTES_PER_SAMPLE, 28)
  header.writeUInt16LE(BYTES_PER_SAMPLE, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(dataSize, 40)
  return Buffer.concat([header, pcm])
}
