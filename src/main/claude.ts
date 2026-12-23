import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { forkSession, getSessionMessages, query } from '@anthropic-ai/claude-agent-sdk'
import { claudeSpawnOptions } from './claudeSpawn'
import type {
  CanUseTool,
  PermissionResult,
  Query,
  SDKMessage,
  SDKUserMessage
} from '@anthropic-ai/claude-agent-sdk'
import type {
  Block,
  ChatMessage,
  FileAttachment,
  ImageAttachment,
  ModelRetryNotice,
  PermissionMode,
  PermissionRequest,
  QuestionAnswer,
  QuestionItem,
  QuestionOption,
  QuestionRequest,
  SessionMeta,
  ThinkingBlock,
  ToolUseBlock,
  UsageEntry
} from '@shared/types'

export interface RuntimeCallbacks {
  onState(
    meta: SessionMeta,
    running: boolean,
    error?: string,
    retry?: ModelRetryNotice
  ): void
  onMessages(changed: ChatMessage[]): void
  /** 用完整消息列表替换（编辑重发截断历史时使用） */
  onMessagesReplaced?(messages: ChatMessage[]): void
  onPersist(messages: ChatMessage[]): void
  onPermissionRequest(request: PermissionRequest): void
  onPermissionResolved(requestId: string): void
  onQuestionRequest(request: QuestionRequest): void
  onQuestionResolved(requestId: string): void
  onUsage(entry: UsageEntry): void
}

export interface RuntimeOptions {
  meta: SessionMeta
  workspacePath: string
  messages: ChatMessage[]
  claudePath: string
  callbacks: RuntimeCallbacks
}

interface RawStreamEvent {
  type: string
  index?: number
  message?: { id?: string; model?: string }
  content_block?: {
    type?: string
    id?: string
    name?: string
    text?: string
    thinking?: string
  }
  delta?: { type?: string; text?: string; thinking?: string; partial_json?: string }
}

interface ContentBlockOp {
  kind: 'thinking' | 'text' | 'tool'
  block: Block
  partial?: string
}

interface PendingPermission {
  toolName: string
  input: Record<string, unknown>
  resolve: (result: PermissionResult) => void
}

interface PendingQuestion {
  input: Record<string, unknown>
  toolUseID?: string
  resolve: (result: PermissionResult) => void
}

interface TurnInfo {
  costUsd?: number
  tokens?: number
  durationMs?: number
  stopReason?: string
  isError?: boolean
  errorText?: string
}

const MAX_TOOL_RESULT = 30000

/**
 * 等待模型响应时的空闲看门狗：超过该时长没有任何模型/工具进展就终止请求并重启 CLI 进程。
 * 可通过环境变量调整，默认 180 秒。
 */
const MODEL_IDLE_TIMEOUT_MS = positiveIntEnv('CLAUDE_WORKBENCH_MODEL_IDLE_TIMEOUT_MS', 180_000)

export class SessionRuntime {
  readonly sessionId: string
  private meta: SessionMeta
  private readonly workspacePath: string
  private readonly claudePath: string
  private readonly callbacks: RuntimeCallbacks
  private messages: ChatMessage[]

  private q: Query | null = null
  private abortController: AbortController | null = null
  private inputQueue: SDKUserMessage[] = []
  private wakeInput: (() => void) | null = null
  /** prompt 生成器代数，重置/超时后递增以让旧生成器退出，避免它继续消费新输入 */
  private generatorSeq = 0
  private closed = false

  private running = false
  private lastError: string | undefined
  private autoAllowedTools = new Set<string>()
  private pendingPermissions = new Map<string, PendingPermission>()
  private pendingQuestions = new Map<string, PendingQuestion>()

  private blockOps = new Map<string, Map<number, ContentBlockOp>>()
  private dirty = new Map<string, ChatMessage>()
  private flushTimer: NodeJS.Timeout | null = null
  private persistTimer: NodeJS.Timeout | null = null
  private turnStartIndex = 0
  private stderrTail: string[] = []
  private interruptFallbackTimer: NodeJS.Timeout | null = null
  private interruptedByUser = false

  /** 等待模型响应阶段的空闲看门狗 */
  private modelIdleTimer: NodeJS.Timeout | null = null
  private lastModelActivityAt = 0
  /** SDK 自动重试 API 请求时的提示信息（不持久化） */
  private retryNotice: ModelRetryNotice | undefined

  /** 运行期间追加指令（steer）的序号，用于 result 时判断是否还有未被回答的追加消息 */
  private steerSeqs: number[] = []
  /** 单调递增的事件序号 */
  private eventSeq = 0
  /** 最近一条新助手消息开始时的序号（message_start / 首次完整 assistant 兜底） */
  private lastAssistantSeq = 0
  /** 追加指令抢占当前回合中：忽略被中断回合残留的流式事件，直到收到它的 result */
  private preemptedForSteer = false

  /** SDK result 里的累计花费 / token，用于计算每轮增量 */
  private cumCostUsd = 0
  private cumTokens = 0
  private cumTokensKnown = true

  constructor(options: RuntimeOptions) {
    this.sessionId = options.meta.id
    this.meta = { ...options.meta }
    this.workspacePath = options.workspacePath
    this.claudePath = options.claudePath
    this.messages = options.messages
    this.callbacks = options.callbacks

    if (typeof options.meta.cumCostUsd === 'number') {
      this.cumCostUsd = options.meta.cumCostUsd
    } else {
      // 兼容旧数据：旧版本消息里保存的是会话累计花费，取最大值作为基线
      let legacyCum = 0
      for (const m of options.messages) {
        if (m.role === 'assistant' && m.tokens === undefined && typeof m.costUsd === 'number') {
          legacyCum = Math.max(legacyCum, m.costUsd)
        }
      }
      this.cumCostUsd = legacyCum
    }
    if (typeof options.meta.cumTokens === 'number') {
      this.cumTokens = options.meta.cumTokens
      this.cumTokensKnown = true
    } else {
      // 旧会话没有累计 token 基线，首次 result 用单轮 usage 近似
      const hasLegacyUsage = options.messages.some(
        (m) => m.role === 'assistant' && typeof m.costUsd === 'number' && m.tokens === undefined
      )
      this.cumTokens = 0
      this.cumTokensKnown = !hasLegacyUsage
    }
  }

  getMeta(): SessionMeta {
    return this.meta
  }

  getMessages(): ChatMessage[] {
    return this.messages
  }

  isRunning(): boolean {
    return this.running
  }

  getError(): string | undefined {
    return this.lastError
  }

  getRetryNotice(): ModelRetryNotice | undefined {
    return this.retryNotice
  }

  async send(
    text: string,
    images: ImageAttachment[] = [],
    files: FileAttachment[] = []
  ): Promise<void> {
    if (this.closed) throw new Error('会话已关闭')
    const trimmed = text.trim()
    const attachments = (Array.isArray(images) ? images : []).filter(isSendableImage)
    const fileAttachments = (Array.isArray(files) ? files : [])
      .filter(isSendableFile)
      .map((file) => ({
        id: file.id,
        name: file.name || path.basename(file.path),
        path: path.resolve(file.path),
        size: typeof file.size === 'number' && Number.isFinite(file.size) ? file.size : undefined
      }))
    if (!trimmed && attachments.length === 0 && fileAttachments.length === 0) return
    // 记录用户实际点击发送的时间（避免被首次启动 CLI 的耗时拖后）
    const sentAt = Date.now()
    const followUp = this.running

    // 首次发送时用第一句话作为对话标题
    if (!followUp && this.meta.title === '新对话') {
      this.updateMeta({
        title: summarizeTitle(trimmed || (attachments.length > 0 ? '[图片]' : '[文件]'))
      })
    }

    try {
      await this.ensureStarted()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.setError(message)
      throw err
    }

    const messageUuid = randomUUID()
    const userMessage: ChatMessage = {
      id: `user-${messageUuid}`,
      role: 'user',
      sdkUuid: messageUuid,
      blocks: trimmed ? [{ type: 'text', text: trimmed }] : [],
      images: attachments.length > 0 ? attachments.map((img) => ({ ...img })) : undefined,
      files: fileAttachments.length > 0 ? fileAttachments.map((file) => ({ ...file })) : undefined,
      createdAt: sentAt
    }

    if (followUp) {
      // 运行中追加指令：消息进入流式输入队列，并抢占（打断）当前回合让新指令立即执行
      this.steerSeqs.push(++this.eventSeq)
      this.messages.push(userMessage)
      this.markDirty(userMessage)
      this.flushNow()
    } else {
      this.turnStartIndex = this.messages.length
      this.messages.push(userMessage)
      this.markDirty(userMessage)

      this.running = true
      this.interruptedByUser = false
      this.lastError = undefined
      this.retryNotice = undefined
      this.callbacks.onState(this.meta, this.running)
      this.flushNow()
    }

    const content: Array<Record<string, unknown>> = []
    if (trimmed) content.push({ type: 'text', text: trimmed })
    for (const img of attachments) {
      content.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: img.mediaType,
          data: dataUrlToBase64(img.dataUrl)
        }
      })
      // 与新版 Claude CLI 行为一致：同时保存到本地并附带路径提示，
      // 便于在代理/模型不支持图片块时仍能通过工具读取原图
      const localPath = saveImageToTempFile(img)
      if (localPath) content.push({ type: 'text', text: `[Image: source: ${localPath}]` })
    }
    for (const file of fileAttachments) {
      // 文件不内嵌内容，只提供本地路径，由 Claude 通过工具按需读取（支持大文件与二进制文件）
      content.push({ type: 'text', text: `[File: source: ${file.path}]` })
    }

    this.inputQueue.push({
      type: 'user',
      message: { role: 'user', content },
      parent_tool_use_id: null,
      uuid: messageUuid
    } as unknown as SDKUserMessage)
    this.wakeInput?.()
    this.wakeInput = null
    // 请求已经发出，开始等待模型响应；看门狗在此期间监控是否有进展
    this.touchModelActivity()

    if (followUp) {
      // 模型正在一次性长回复（如写长文）时，排队消息无法在本次 API 调用中途插入，
      // 这里主动打断当前回合，让 CLI 立即把新指令作为下一轮执行。
      this.preemptCurrentTurn()
    }
  }

  /**
   * 编辑已发送的用户消息并重新发送：截断该消息及之后的对话，
   * 从会话记录中定位被编辑消息之前的位置 fork 出新会话以保留之前上下文，
   * 再作为新的一轮发送编辑后的内容。
   */
  async editAndResend(
    messageId: string,
    text: string,
    images: ImageAttachment[] = [],
    files: FileAttachment[] = []
  ): Promise<void> {
    if (this.closed) throw new Error('会话已关闭')
    if (this.running) throw new Error('当前对话正在执行中，请先停止后再编辑')
    const trimmed = text.trim()
    const attachments = (Array.isArray(images) ? images : []).filter(isSendableImage)
    const fileAttachments = (Array.isArray(files) ? files : [])
      .filter(isSendableFile)
      .map((file) => ({
        id: file.id,
        name: file.name || path.basename(file.path),
        path: path.resolve(file.path),
        size: typeof file.size === 'number' && Number.isFinite(file.size) ? file.size : undefined
      }))
    if (!trimmed && attachments.length === 0 && fileAttachments.length === 0) return

    const index = this.messages.findIndex((m) => m.id === messageId && m.role === 'user')
    if (index < 0) throw new Error('要编辑的消息不存在或已被移除')

    const edited = this.messages[index]
    const kept = this.messages.slice(0, index)

    // 根据 SDK 会话记录 fork 出截断后的新会话，保留被编辑消息之前的历史上下文
    let nextClaudeSessionId: string | undefined
    const oldClaudeSessionId = this.meta.claudeSessionId
    if (oldClaudeSessionId && edited.sdkUuid) {
      try {
        const transcript = await getSessionMessages(oldClaudeSessionId, {
          dir: this.workspacePath,
          includeSystemMessages: true
        })
        const pos = transcript.findIndex((m) => m.uuid === edited.sdkUuid)
        if (pos > 0) {
          const fork = await forkSession(oldClaudeSessionId, {
            dir: this.workspacePath,
            upToMessageId: transcript[pos - 1].uuid
          })
          nextClaudeSessionId = fork.sessionId
        }
      } catch (err) {
        console.warn('[claude] fork 会话记录失败，将从新会话重新开始', err)
      }
    }

    this.resetQuery()

    const patch: Partial<SessionMeta> = { claudeSessionId: nextClaudeSessionId }
    // 编辑第一条用户消息时同步更新自动生成的标题
    if (!kept.some((m) => m.role === 'user')) {
      patch.title = summarizeTitle(
        trimmed || (attachments.length > 0 ? '[图片]' : '[文件]')
      )
    }
    this.updateMeta(patch)

    // 先确认新的会话进程可以启动，失败时保留原有消息不截断
    try {
      await this.ensureStarted()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.setError(message)
      throw err
    }

    // 截断本地消息并通知渲染层替换
    this.messages.splice(index)
    this.turnStartIndex = this.messages.length
    this.persistNow()
    this.callbacks.onMessagesReplaced?.([...this.messages])

    await this.send(trimmed, attachments, fileAttachments)
  }

  /** 让当前 prompt 生成器失效并唤醒它退出 */
  private discardPrompt(): void {
    this.generatorSeq += 1
    const wake = this.wakeInput
    this.wakeInput = null
    wake?.()
  }

  /** 中止并清理当前 SDK 会话进程，保留 SessionRuntime 供后续重新启动 */
  private resetQuery(): void {
    const oldQuery = this.q
    this.q = null
    this.discardPrompt()
    if (oldQuery) {
      try {
        this.abortController?.abort()
      } catch {
        // 忽略中止失败
      }
    }
    this.abortController = null
    this.inputQueue = []
    this.steerSeqs = []
    this.preemptedForSteer = false
    this.interruptedByUser = false
    this.activeStreamMessageId = null
    this.blockOps.clear()
    this.dirty.clear()
    this.disarmModelWatchdog()
    this.retryNotice = undefined
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    if (this.interruptFallbackTimer) {
      clearTimeout(this.interruptFallbackTimer)
      this.interruptFallbackTimer = null
    }
    this.running = false
    this.lastError = undefined
    this.turnStartIndex = this.messages.length
    this.lastAssistantSeq = 0
    this.eventSeq = 0
    this.resolveAllPending('对话消息已被编辑，操作已取消')
  }

  private preemptCurrentTurn(): void {
    if (!this.running || !this.q || this.preemptedForSteer) return
    const q = this.q
    this.resolveAllPending('已被新的指令打断')
    this.interruptedByUser = true
    this.preemptedForSteer = true
    void q.interrupt().catch((err) => {
      console.warn('[claude] 打断当前回合失败', err)
      this.preemptedForSteer = false
      this.interruptedByUser = false
    })
  }

  async stop(): Promise<void> {
    this.disarmModelWatchdog()
    this.retryNotice = undefined
    this.resolveAllPending('用户中断了本次操作')
    // 丢弃还没送进 SDK 的追加消息，并让 CLI 取消已排队的追加消息
    this.inputQueue = []
    this.steerSeqs = []
    this.preemptedForSteer = false
    if (!this.running) return
    this.interruptedByUser = true
    const q = this.q
    if (q) {
      try {
        const interrupt = q.interrupt.bind(q) as (opts?: { cancelQueued?: boolean }) => Promise<unknown>
        await interrupt({ cancelQueued: true })
      } catch (err) {
        console.warn('[claude] interrupt 失败', err)
      }
      // 兜底：中断后若迟迟没有收到 result 事件，强制结束本轮
      if (this.interruptFallbackTimer) clearTimeout(this.interruptFallbackTimer)
      this.interruptFallbackTimer = setTimeout(() => {
        if (!this.running) return
        this.interruptedByUser = false
        this.preemptedForSteer = false
        this.disarmModelWatchdog()
        this.finishTurn({
          costUsd: undefined,
          durationMs: undefined,
          stopReason: 'interrupted',
          isError: false
        })
        this.q = null
        this.discardPrompt()
        this.abortController?.abort()
        this.abortController = null
      }, 4000)
    } else {
      this.finishTurn({ stopReason: 'interrupted', isError: false })
    }
  }

  async setModel(model: string): Promise<void> {
    this.updateMeta({ model: model || undefined })
    if (this.q) {
      try {
        await this.q.setModel(model || undefined)
      } catch (err) {
        console.warn('[claude] setModel 失败', err)
      }
    }
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    this.updateMeta({ permissionMode: mode })
    if (this.q) {
      try {
        await this.q.setPermissionMode(mode)
      } catch (err) {
        console.warn('[claude] setPermissionMode 失败', err)
      }
    }
  }

  resolvePermission(requestId: string, decision: 'allow' | 'allow_session' | 'deny', message?: string): void {
    const pending = this.pendingPermissions.get(requestId)
    if (!pending) return
    this.pendingPermissions.delete(requestId)
    this.callbacks.onPermissionResolved(requestId)
    if (decision === 'deny') {
      pending.resolve({ behavior: 'deny', message: message || '用户拒绝了此操作' })
      this.touchModelActivity()
      return
    }
    if (decision === 'allow_session') {
      this.autoAllowedTools.add(pending.toolName)
    }
    pending.resolve({ behavior: 'allow', updatedInput: pending.input })
    // 等待用户确认期间看门狗处于暂停状态，恢复后重新开始计时
    this.touchModelActivity()
  }

  resolveQuestion(requestId: string, response: QuestionAnswer): void {
    const pending = this.pendingQuestions.get(requestId)
    if (!pending) return
    this.pendingQuestions.delete(requestId)
    this.callbacks.onQuestionResolved(requestId)

    const answers: Record<string, string> = {}
    if (!response.skipped) {
      for (const [question, value] of Object.entries(response.answers ?? {})) {
        if (typeof value === 'string' && value.trim()) answers[question] = value.trim()
      }
    }

    if (pending.toolUseID) {
      for (const message of this.messages) {
        const tool = message.blocks.find(
          (b): b is ToolUseBlock => b.type === 'tool_use' && b.id === pending.toolUseID
        )
        if (tool) {
          tool.answers = { ...answers }
          this.markDirty(message)
          break
        }
      }
    }

    pending.resolve({
      behavior: 'allow',
      updatedInput: { ...pending.input, answers }
    })
    this.touchModelActivity()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.inputQueue = []
    this.steerSeqs = []
    this.preemptedForSteer = false
    this.resolveAllPending('会话已关闭')
    this.disarmModelWatchdog()
    this.retryNotice = undefined
    if (this.flushTimer) clearTimeout(this.flushTimer)
    if (this.persistTimer) clearTimeout(this.persistTimer)
    if (this.interruptFallbackTimer) clearTimeout(this.interruptFallbackTimer)
    this.callbacks.onPersist(this.messages)
    this.discardPrompt()
    try {
      this.abortController?.abort()
    } catch {
      // 忽略
    }
    this.q = null
  }

  private updateMeta(patch: Partial<SessionMeta>): void {
    Object.assign(this.meta, patch, { updatedAt: Date.now() })
    this.callbacks.onState(this.meta, this.running, this.lastError, this.retryNotice)
  }

  private setError(message: string): void {
    this.lastError = message
    const last = this.findLastAssistant()
    if (last) {
      last.isError = true
      last.errorText = last.errorText || message
      this.markDirty(last)
    }
    this.callbacks.onState(this.meta, this.running, message, this.retryNotice)
  }

  private async ensureStarted(): Promise<void> {
    if (this.q) return
    if (!fs.existsSync(this.workspacePath)) {
      throw new Error(`工作区目录不存在：${this.workspacePath}`)
    }

    const self = this
    const generation = ++this.generatorSeq
    const prompt = (async function* (): AsyncGenerator<SDKUserMessage> {
      while (!self.closed && self.generatorSeq === generation) {
        if (self.inputQueue.length === 0) {
          await new Promise<void>((resolve) => {
            self.wakeInput = resolve
          })
          if (self.closed || self.generatorSeq !== generation) break
        }
        while (
          !self.closed &&
          self.generatorSeq === generation &&
          self.inputQueue.length > 0
        ) {
          yield self.inputQueue.shift()!
        }
      }
    })()

    this.abortController = new AbortController()
    this.stderrTail = []

    const canUseTool: CanUseTool = (toolName, input, opts) => this.handleCanUseTool(toolName, input, opts)

    const q = query({
      prompt,
      options: {
        cwd: this.workspacePath,
        pathToClaudeCodeExecutable: this.claudePath,
        resume: this.meta.claudeSessionId,
        permissionMode: this.meta.permissionMode,
        allowDangerouslySkipPermissions: true,
        model: this.meta.model || undefined,
        includePartialMessages: true,
        settingSources: ['user', 'project', 'local'],
        abortController: this.abortController,
        canUseTool,
        env: buildClaudeEnv(),
        ...claudeSpawnOptions(this.claudePath),
        stderr: (data: string) => {
          for (const line of data.split('\n')) {
            if (line.trim()) this.stderrTail.push(line.trim())
          }
          if (this.stderrTail.length > 20) this.stderrTail.splice(0, this.stderrTail.length - 20)
        }
      }
    })
    this.q = q

    void (async () => {
      try {
        for await (const msg of q) {
          if (this.closed || this.q !== q) break
          this.handleSdkMessage(msg)
        }
      } catch (err) {
        if (!this.closed && this.q === q) {
          const base = err instanceof Error ? err.message : String(err)
          const detail = this.stderrTail.slice(-3).join(' | ')
          this.setError(detail ? `${base}（${detail}）` : base)
        }
      } finally {
        if (this.q !== q) return
        this.q = null
        if (this.running && !this.closed) {
          this.finishTurn({ stopReason: 'error', isError: true })
        }
        if (!this.closed) {
          this.callbacks.onState(this.meta, this.running, this.lastError)
        }
      }
    })()
  }

  private handleSdkMessage(msg: SDKMessage): void {
    const record = msg as unknown as Record<string, unknown>
    const type = record.type as string

    if (type === 'system') {
      const subtype = record.subtype as string | undefined
      if (subtype === 'api_retry') {
        this.handleApiRetry(record)
        return
      }
      // status=requesting 只是发起请求的状态提示，不能算作“有进展”，否则会无限延长超时
      if (subtype === 'status' && record.status !== 'compacting') return
      this.touchModelActivity()
      if (subtype === 'init') {
        const sessionId = record.session_id as string | undefined
        const patch: Partial<SessionMeta> = {}
        if (sessionId && sessionId !== this.meta.claudeSessionId) patch.claudeSessionId = sessionId
        if (Object.keys(patch).length > 0) this.updateMeta(patch)
      }
      return
    }

    // 任何非 api_retry 的 SDK 消息都说明模型或工具仍有进展，重置空闲看门狗
    this.touchModelActivity()

    if (type === 'stream_event') {
      if (record.parent_tool_use_id) return
      // 被追加指令打断的回合残留事件不再写入界面，等待它自己的 result 结算
      if (this.preemptedForSteer) return
      const ev = record.event as RawStreamEvent | undefined
      if (ev) this.handleStreamEvent(ev)
      return
    }

    if (type === 'assistant') {
      if (record.parent_tool_use_id) return
      if (this.preemptedForSteer) return
      this.ingestAssistantFallback(record)
      return
    }

    if (type === 'user') {
      if (record.parent_tool_use_id) return
      this.handleToolResults(record)
      return
    }

    if (type === 'result') {
      this.disarmModelWatchdog()
      this.retryNotice = undefined
      const sessionId = record.session_id as string | undefined
      if (sessionId && sessionId !== this.meta.claudeSessionId) {
        this.updateMeta({ claudeSessionId: sessionId })
      }
      if (this.interruptFallbackTimer) {
        clearTimeout(this.interruptFallbackTimer)
        this.interruptFallbackTimer = null
      }
      const wasInterrupted = this.interruptedByUser
      this.interruptedByUser = false
      this.preemptedForSteer = false
      const { turnCostUsd, turnTokens } = this.consumeResultUsage(record)
      if ((turnCostUsd ?? 0) > 0 || (turnTokens ?? 0) > 0) {
        this.callbacks.onUsage({
          t: Date.now(),
          costUsd: turnCostUsd ?? 0,
          tokens: turnTokens ?? 0
        })
      }
      const usageInfo = { costUsd: turnCostUsd, tokens: turnTokens }
      const info: TurnInfo = wasInterrupted
        ? { stopReason: 'interrupted', isError: false, ...usageInfo }
        : {
            ...usageInfo,
            durationMs: typeof record.duration_ms === 'number' ? record.duration_ms : undefined,
            stopReason:
              (typeof record.stop_reason === 'string' && record.stop_reason) ||
              (typeof record.subtype === 'string' ? record.subtype : undefined),
            isError: Boolean(record.is_error),
            errorText:
              typeof record.result === 'string' && record.is_error ? record.result : undefined
          }
      // 有追加指令还没被本轮回答（含停止后刚发送的新指令）：CLI 会为它开启新一轮，
      // 本轮只结算统计信息并保持运行中状态
      const unanswered = this.steerSeqs.filter((seq) => seq > this.lastAssistantSeq)
      if (unanswered.length > 0) {
        this.steerSeqs = unanswered
        this.applyTurnSummary(info)
        this.activeStreamMessageId = null
        this.turnStartIndex = this.messages.length
        this.persistNow()
        this.flushNow()
        this.callbacks.onState(this.meta, this.running, this.lastError)
        // CLI 会为追加指令开启新一轮，重新开始等待模型响应
        this.touchModelActivity()
        return
      }
      if (wasInterrupted) {
        this.steerSeqs = []
        this.inputQueue = []
      }
      this.finishTurn(info)
      return
    }
    // 其余 SDK 事件（status、thinking_tokens、compact 等）暂不在界面展示
  }

  private handleStreamEvent(ev: RawStreamEvent): void {
    if (ev.type === 'message_start') {
      const sdkMessageId = ev.message?.id
      if (!sdkMessageId) return
      const uiId = `sdk-${sdkMessageId}`
      this.activeStreamMessageId = uiId
      this.lastAssistantSeq = ++this.eventSeq
      let message = this.messages.find((m) => m.id === uiId)
      if (!message) {
        message = {
          id: uiId,
          role: 'assistant',
          blocks: [],
          createdAt: Date.now(),
          model: ev.message?.model
        }
        this.messages.push(message)
        this.blockOps.set(uiId, new Map())
      }
      this.markDirty(message)
      return
    }

    const uiId = this.activeStreamMessageId
    if (!uiId) return
    const target = this.messages.find((m) => m.id === uiId)
    const ops = this.blockOps.get(uiId)
    if (!target || !ops) return

    if (ev.type === 'content_block_start' && typeof ev.index === 'number' && ev.content_block) {
      const cb = ev.content_block
      if (cb.type === 'thinking') {
        const block: ThinkingBlock = { type: 'thinking', thinking: cb.thinking ?? '' }
        target.blocks.push(block)
        ops.set(ev.index, { kind: 'thinking', block })
      } else if (cb.type === 'text') {
        const block: Block = { type: 'text', text: cb.text ?? '' }
        target.blocks.push(block)
        ops.set(ev.index, { kind: 'text', block })
      } else if (cb.type === 'tool_use') {
        const block: ToolUseBlock = {
          type: 'tool_use',
          id: cb.id ?? `tool-${randomUUID()}`,
          name: cb.name ?? 'Tool',
          input: {},
          status: 'running'
        }
        target.blocks.push(block)
        ops.set(ev.index, { kind: 'tool', block, partial: '' })
      }
      this.markDirty(target)
      return
    }

    if (ev.type === 'content_block_delta' && typeof ev.index === 'number' && ev.delta) {
      const op = ops.get(ev.index)
      if (!op) return
      if (ev.delta.type === 'text_delta' && op.kind === 'text' && op.block.type === 'text') {
        op.block.text += ev.delta.text ?? ''
      } else if (ev.delta.type === 'thinking_delta' && op.kind === 'thinking' && op.block.type === 'thinking') {
        op.block.thinking += ev.delta.thinking ?? ''
      } else if (ev.delta.type === 'input_json_delta' && op.kind === 'tool') {
        op.partial = (op.partial ?? '') + (ev.delta.partial_json ?? '')
      } else {
        return
      }
      this.markDirty(target)
      return
    }

    if (ev.type === 'content_block_stop' && typeof ev.index === 'number') {
      const op = ops.get(ev.index)
      if (op?.kind === 'tool' && op.block.type === 'tool_use') {
        const raw = (op.partial ?? '').trim()
        if (raw) {
          try {
            const parsed = JSON.parse(raw) as unknown
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              op.block.input = parsed as Record<string, unknown>
            }
          } catch {
            // 保留空对象，等待完整 assistant 消息兜底
          }
        }
        this.markDirty(target)
      }
      return
    }
  }

  private activeStreamMessageId: string | null = null

  private ingestAssistantFallback(record: Record<string, unknown>): void {
    const messageObj = record.message as
      | { id?: string; model?: string; content?: Array<Record<string, unknown>> }
      | undefined
    if (!messageObj?.id || !Array.isArray(messageObj.content)) return
    const uiId = `sdk-${messageObj.id}`
    const existing = this.messages.find((m) => m.id === uiId)
    if (existing) {
      // 流式事件已经完整构建了该消息，这里只用来兜底补齐尚未解析出的工具入参
      for (const rawBlock of messageObj.content) {
        if (rawBlock.type === 'tool_use' && typeof rawBlock.id === 'string') {
          const tool = existing.blocks.find(
            (b): b is ToolUseBlock => b.type === 'tool_use' && b.id === rawBlock.id
          )
          if (tool && Object.keys(tool.input).length === 0 && rawBlock.input && typeof rawBlock.input === 'object') {
            tool.input = rawBlock.input as Record<string, unknown>
            this.markDirty(existing)
          }
        }
      }
      return
    }
    // 没有收到流式事件时（兼容兜底），用完整 assistant 消息构建
    // 只有新建助手消息才推进序号，避免把追加指令前就已开始的回答误判为已回答追加指令
    this.lastAssistantSeq = ++this.eventSeq
    const message: ChatMessage = {
      id: uiId,
      role: 'assistant',
      blocks: [],
      createdAt: Date.now(),
      model: messageObj.model
    }
    for (const rawBlock of messageObj.content) {
      if (rawBlock.type === 'thinking' && typeof rawBlock.thinking === 'string') {
        message.blocks.push({ type: 'thinking', thinking: rawBlock.thinking })
      } else if (rawBlock.type === 'text' && typeof rawBlock.text === 'string') {
        message.blocks.push({ type: 'text', text: rawBlock.text })
      } else if (rawBlock.type === 'tool_use') {
        message.blocks.push({
          type: 'tool_use',
          id: typeof rawBlock.id === 'string' ? rawBlock.id : `tool-${randomUUID()}`,
          name: typeof rawBlock.name === 'string' ? rawBlock.name : 'Tool',
          input:
            rawBlock.input && typeof rawBlock.input === 'object' && !Array.isArray(rawBlock.input)
              ? (rawBlock.input as Record<string, unknown>)
              : {},
          status: 'running'
        })
      }
    }
    this.messages.push(message)
    this.markDirty(message)
  }

  private handleToolResults(record: Record<string, unknown>): void {
    const messageObj = record.message as
      | { content?: string | Array<Record<string, unknown>> }
      | undefined
    const content = messageObj?.content
    if (!Array.isArray(content)) return
    for (const rawBlock of content) {
      if (rawBlock.type !== 'tool_result' || typeof rawBlock.tool_use_id !== 'string') continue
      const toolUseId = rawBlock.tool_use_id
      const isError = Boolean(rawBlock.is_error)
      const text = normalizeToolResultContent(rawBlock.content)
      for (const message of this.messages) {
        const tool = message.blocks.find(
          (b): b is ToolUseBlock => b.type === 'tool_use' && b.id === toolUseId
        )
        if (tool) {
          tool.result = text.length > MAX_TOOL_RESULT ? `${text.slice(0, MAX_TOOL_RESULT)}\n…（输出过长已截断）` : text
          tool.status = isError ? 'error' : 'done'
          this.markDirty(message)
          break
        }
      }
    }
    // 工具结束后即将再次请求模型，恢复空闲计时
    this.touchModelActivity()
  }

  /** 当前回合是否还有执行中的工具（工具执行期间不适用模型响应超时） */
  private hasRunningTool(): boolean {
    for (let i = this.turnStartIndex; i < this.messages.length; i++) {
      const message = this.messages[i]
      if (message.role !== 'assistant') continue
      for (const block of message.blocks) {
        if (block.type === 'tool_use' && block.status === 'running') return true
      }
    }
    return false
  }

  /** 等待用户确认权限/回答问卷、或工具正在执行时暂停看门狗 */
  private watchdogBlocked(): boolean {
    return (
      !this.running ||
      !this.q ||
      this.closed ||
      this.pendingPermissions.size > 0 ||
      this.pendingQuestions.size > 0 ||
      this.hasRunningTool()
    )
  }

  private disarmModelWatchdog(): void {
    if (this.modelIdleTimer) {
      clearTimeout(this.modelIdleTimer)
      this.modelIdleTimer = null
    }
  }

  private scheduleModelWatchdog(delay: number): void {
    this.disarmModelWatchdog()
    this.modelIdleTimer = setTimeout(() => {
      this.modelIdleTimer = null
      this.onModelWatchdogTimer()
    }, Math.max(1, delay))
  }

  /** 有新的模型/工具进展，或刚发出请求时调用，重置空闲计时 */
  private touchModelActivity(): void {
    if (!this.running || !this.q || this.closed) return
    if (this.watchdogBlocked()) {
      this.disarmModelWatchdog()
      return
    }
    this.lastModelActivityAt = Date.now()
    if (this.retryNotice) {
      this.retryNotice = undefined
      this.callbacks.onState(this.meta, this.running, this.lastError)
    }
    this.scheduleModelWatchdog(MODEL_IDLE_TIMEOUT_MS)
  }

  private onModelWatchdogTimer(): void {
    if (!this.running || !this.q || this.closed) return
    if (this.pendingPermissions.size > 0 || this.pendingQuestions.size > 0) return
    if (this.hasRunningTool()) return
    const idleMs = Date.now() - this.lastModelActivityAt
    if (idleMs < MODEL_IDLE_TIMEOUT_MS) {
      this.scheduleModelWatchdog(MODEL_IDLE_TIMEOUT_MS - idleMs)
      return
    }
    this.handleResponseTimeout(idleMs)
  }

  /** SDK 对可重试的 API 错误会自动重试，这里把重试状态同步到界面 */
  private handleApiRetry(record: Record<string, unknown>): void {
    if (!this.running || !this.q || this.closed) return
    const attempt = numOrZero(record.attempt)
    const maxRetries = numOrZero(record.max_retries)
    this.retryNotice = { attempt, maxRetries }
    console.warn('[claude] API 请求失败，SDK 准备重试', {
      sessionId: this.sessionId,
      attempt,
      maxRetries,
      errorStatus: record.error_status ?? null
    })
    // 不重置空闲计时：如果重试一直不成功，看门狗会在总空闲时长超限后终止请求
    this.callbacks.onState(this.meta, this.running, this.lastError, this.retryNotice)
  }

  /**
   * 等待模型响应超时：终止卡住的 CLI 子进程并结束本轮，错误会写到最后一条助手消息上。
   * 下一次发送时 ensureStarted() 会重新拉起 CLI 并恢复会话，无需重开窗口。
   */
  private handleResponseTimeout(idleMs: number): void {
    if (!this.running || !this.q || this.closed) return
    const seconds = Math.max(1, Math.round(idleMs / 1000))
    const retried = this.retryNotice
      ? `（接口已重试 ${Math.max(1, this.retryNotice.attempt)} 次仍无响应）`
      : ''
    const message = `等待模型响应超时（${seconds} 秒无返回）${retried}，已自动停止本次请求，可直接重新发送。`
    console.warn('[claude] 等待模型响应超时，终止当前 CLI 请求', {
      sessionId: this.sessionId,
      idleMs,
      retry: this.retryNotice
    })

    this.disarmModelWatchdog()
    this.retryNotice = undefined
    // 先置空 q，ensureStarted 里的 for-await 收尾时会因为 this.q !== q 跳过重复处理
    this.q = null
    this.discardPrompt()
    this.inputQueue = []
    this.steerSeqs = []
    this.preemptedForSteer = false
    this.interruptedByUser = false
    this.activeStreamMessageId = null
    this.blockOps.clear()
    if (this.interruptFallbackTimer) {
      clearTimeout(this.interruptFallbackTimer)
      this.interruptFallbackTimer = null
    }
    this.resolveAllPending('等待模型响应超时，操作已取消')
    this.lastError = message
    try {
      this.abortController?.abort()
    } catch {
      // 忽略中止失败
    }
    this.abortController = null
    this.finishTurn({
      costUsd: undefined,
      durationMs: undefined,
      stopReason: 'timeout',
      isError: true,
      errorText: message
    })
  }

  private finishTurn(info: TurnInfo): void {
    this.disarmModelWatchdog()
    this.retryNotice = undefined
    this.applyTurnSummary(info)
    this.running = false
    this.activeStreamMessageId = null
    this.steerSeqs = []
    this.inputQueue = []
    this.persistNow()
    this.flushNow()
    this.callbacks.onState(this.meta, this.running, this.lastError)
  }

  /** 把一轮的用量 / 耗时等信息写到本轮最后一条助手消息上（不改变运行状态） */
  private applyTurnSummary(info: TurnInfo): void {
    let last = this.findLastAssistant(this.turnStartIndex)
    if (!last && (info.isError || info.errorText)) {
      last = {
        id: `sdk-error-${randomUUID()}`,
        role: 'assistant',
        blocks: [],
        createdAt: Date.now()
      }
      this.messages.push(last)
    }
    if (last) {
      if (info.costUsd !== undefined) last.costUsd = info.costUsd
      if (info.tokens !== undefined) last.tokens = info.tokens
      if (info.durationMs !== undefined) last.durationMs = info.durationMs
      if (info.stopReason) last.stopReason = info.stopReason
      if (info.isError) last.isError = true
      if (info.errorText) last.errorText = info.errorText
      this.markDirty(last)
    }
  }

  /**
   * result 里的 total_cost_usd / modelUsage 是累计值（流式会话跨轮累加），
   * 与上次基线相减得到本轮增量，并把新基线写回 meta 以便重启/恢复会话后继续正确统计。
   */
  private consumeResultUsage(record: Record<string, unknown>): {
    turnCostUsd?: number
    turnTokens?: number
  } {
    let turnCostUsd: number | undefined
    let turnTokens: number | undefined

    if (typeof record.total_cost_usd === 'number' && Number.isFinite(record.total_cost_usd)) {
      const totalCost = record.total_cost_usd
      let delta = totalCost - this.cumCostUsd
      if (delta < -1e-9) delta = totalCost // /clear 等导致累计被重置
      turnCostUsd = delta > 0 ? Math.round(delta * 1e6) / 1e6 : 0
      this.cumCostUsd = totalCost
      this.meta.cumCostUsd = totalCost
    }

    const { totalTokens, turnTokens: mainLoopTokens } = parseResultTokens(record)
    if (totalTokens !== undefined) {
      if (this.cumTokensKnown) {
        let delta = totalTokens - this.cumTokens
        if (delta < -1e-9) delta = totalTokens
        turnTokens = Math.max(0, Math.round(delta))
      } else {
        // 旧会话缺少累计基线：首次用单轮 usage 近似，同时记录新基线
        turnTokens = Math.max(0, Math.round(mainLoopTokens ?? 0))
        this.cumTokensKnown = true
      }
      this.cumTokens = totalTokens
      this.meta.cumTokens = totalTokens
    } else if (mainLoopTokens !== undefined) {
      turnTokens = Math.max(0, Math.round(mainLoopTokens))
      this.cumTokens += turnTokens
      this.meta.cumTokens = this.cumTokens
      this.cumTokensKnown = true
    }

    return { turnCostUsd, turnTokens }
  }

  private findLastAssistant(fromIndex = 0): ChatMessage | undefined {
    for (let i = this.messages.length - 1; i >= fromIndex; i--) {
      if (this.messages[i].role === 'assistant') return this.messages[i]
    }
    return undefined
  }

  private async handleCanUseTool(
    toolName: string,
    input: Record<string, unknown>,
    opts: {
      signal: AbortSignal
      title?: string
      decisionReason?: string
      blockedPath?: string
      toolUseID?: string
    }
  ): Promise<PermissionResult> {
    if (this.closed) return { behavior: 'deny', message: '会话已关闭' }
    if (toolName === 'AskUserQuestion') {
      return this.handleAskUserQuestion(input, opts)
    }
    if (this.autoAllowedTools.has(toolName)) {
      return { behavior: 'allow', updatedInput: input }
    }

    const requestId = randomUUID()
    const request: PermissionRequest = {
      requestId,
      sessionId: this.sessionId,
      toolName,
      input,
      title: opts.title,
      decisionReason: opts.decisionReason,
      blockedPath: opts.blockedPath,
      createdAt: Date.now()
    }
    return new Promise<PermissionResult>((resolve) => {
      this.pendingPermissions.set(requestId, { toolName, input, resolve })
      if (opts.signal.aborted) {
        this.pendingPermissions.delete(requestId)
        resolve({ behavior: 'deny', message: '操作已取消' })
        return
      }
      opts.signal.addEventListener(
        'abort',
        () => {
          if (this.pendingPermissions.delete(requestId)) {
            this.callbacks.onPermissionResolved(requestId)
            resolve({ behavior: 'deny', message: '操作已取消' })
          }
        },
        { once: true }
      )
      this.disarmModelWatchdog()
      this.callbacks.onPermissionRequest(request)
    })
  }

  private handleAskUserQuestion(
    input: Record<string, unknown>,
    opts: { signal: AbortSignal; toolUseID?: string }
  ): Promise<PermissionResult> {
    const questions = normalizeQuestions(input.questions)
    if (questions.length === 0) {
      return Promise.resolve({
        behavior: 'deny',
        message: '问卷内容无效，无法展示给用户。'
      })
    }
    const requestId = randomUUID()
    const request: QuestionRequest = {
      requestId,
      sessionId: this.sessionId,
      questions,
      createdAt: Date.now()
    }
    return new Promise<PermissionResult>((resolve) => {
      this.pendingQuestions.set(requestId, { input, toolUseID: opts.toolUseID, resolve })
      if (opts.signal.aborted) {
        this.pendingQuestions.delete(requestId)
        resolve({ behavior: 'deny', message: '操作已取消' })
        return
      }
      opts.signal.addEventListener(
        'abort',
        () => {
          if (this.pendingQuestions.delete(requestId)) {
            this.callbacks.onQuestionResolved(requestId)
            resolve({ behavior: 'deny', message: '操作已取消' })
          }
        },
        { once: true }
      )
      this.disarmModelWatchdog()
      this.callbacks.onQuestionRequest(request)
    })
  }

  private resolveAllPending(message: string): void {
    for (const [requestId, pending] of this.pendingPermissions) {
      this.pendingPermissions.delete(requestId)
      this.callbacks.onPermissionResolved(requestId)
      pending.resolve({ behavior: 'deny', message })
    }
    for (const [requestId, pending] of this.pendingQuestions) {
      this.pendingQuestions.delete(requestId)
      this.callbacks.onQuestionResolved(requestId)
      pending.resolve({ behavior: 'deny', message })
    }
  }

  private markDirty(message: ChatMessage): void {
    this.dirty.set(message.id, message)
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null
        this.flushNow()
      }, 25)
    }
  }

  private flushNow(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    if (this.dirty.size === 0) return
    const changed = [...this.dirty.values()]
    this.dirty.clear()
    this.callbacks.onMessages(changed)
    this.schedulePersist()
  }

  private schedulePersist(): void {
    if (this.persistTimer) return
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      this.callbacks.onPersist(this.messages)
    }, 400)
  }

  private persistNow(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    this.callbacks.onPersist(this.messages)
  }
}

function parseResultTokens(record: Record<string, unknown>): {
  totalTokens?: number
  turnTokens?: number
} {
  let totalTokens: number | undefined
  const modelUsage = record.modelUsage
  if (modelUsage && typeof modelUsage === 'object') {
    let sum = 0
    let hasAny = false
    for (const value of Object.values(modelUsage as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue
      const mu = value as Record<string, unknown>
      sum +=
        numOrZero(mu.inputTokens) +
        numOrZero(mu.outputTokens) +
        numOrZero(mu.cacheReadInputTokens) +
        numOrZero(mu.cacheCreationInputTokens)
      hasAny = true
    }
    if (hasAny) totalTokens = sum
  }

  let turnTokens: number | undefined
  const usage = record.usage
  if (usage && typeof usage === 'object') {
    const u = usage as Record<string, unknown>
    const n =
      numOrZero(u.input_tokens) +
      numOrZero(u.output_tokens) +
      numOrZero(u.cache_read_input_tokens) +
      numOrZero(u.cache_creation_input_tokens)
    if (n > 0) turnTokens = n
  }

  return { totalTokens, turnTokens }
}

function normalizeQuestions(raw: unknown): QuestionItem[] {
  if (!Array.isArray(raw)) return []
  const questions: QuestionItem[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const q = item as Record<string, unknown>
    const question = typeof q.question === 'string' ? q.question : ''
    if (!question.trim()) continue
    const options: QuestionOption[] = []
    if (Array.isArray(q.options)) {
      for (const opt of q.options) {
        if (!opt || typeof opt !== 'object') continue
        const o = opt as Record<string, unknown>
        const label = typeof o.label === 'string' ? o.label : ''
        if (!label.trim()) continue
        options.push({
          label,
          description: typeof o.description === 'string' ? o.description : '',
          preview: typeof o.preview === 'string' && o.preview ? o.preview : undefined
        })
      }
    }
    if (options.length === 0) continue
    questions.push({
      question,
      header: typeof q.header === 'string' && q.header ? q.header : `问题 ${questions.length + 1}`,
      options,
      multiSelect: q.multiSelect === true
    })
  }
  return questions
}

function numOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function positiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (!raw) return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

const SUPPORTED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

function isSendableImage(img: unknown): img is ImageAttachment {
  if (!img || typeof img !== 'object') return false
  const candidate = img as Partial<ImageAttachment>
  return (
    typeof candidate.id === 'string' &&
    typeof candidate.mediaType === 'string' &&
    SUPPORTED_IMAGE_TYPES.has(candidate.mediaType) &&
    typeof candidate.dataUrl === 'string' &&
    candidate.dataUrl.startsWith(`data:${candidate.mediaType};base64,`)
  )
}

function isSendableFile(file: unknown): file is FileAttachment {
  if (!file || typeof file !== 'object') return false
  const candidate = file as Partial<FileAttachment>
  return (
    typeof candidate.id === 'string' &&
    typeof candidate.path === 'string' &&
    candidate.path.trim().length > 0 &&
    path.isAbsolute(candidate.path.trim()) &&
    (candidate.name === undefined || typeof candidate.name === 'string')
  )
}

function dataUrlToBase64(dataUrl: string): string {
  const idx = dataUrl.indexOf(',')
  return idx >= 0 ? dataUrl.slice(idx + 1) : dataUrl
}

const IMAGE_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp'
}

function saveImageToTempFile(img: ImageAttachment): string | null {
  try {
    const dir = path.join(os.tmpdir(), 'claude-workbench-images')
    fs.mkdirSync(dir, { recursive: true })
    const ext = IMAGE_EXTENSIONS[img.mediaType] ?? 'png'
    const file = path.join(dir, `${randomUUID()}.${ext}`)
    fs.writeFileSync(file, Buffer.from(dataUrlToBase64(img.dataUrl), 'base64'))
    return file
  } catch (err) {
    console.warn('[claude] 保存图片到本地失败', err)
    return null
  }
}

function summarizeTitle(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length > 28 ? `${oneLine.slice(0, 28)}…` : oneLine || '新对话'
}

function normalizeToolResultContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const item of content) {
      if (typeof item === 'string') {
        parts.push(item)
      } else if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>
        if (obj.type === 'text' && typeof obj.text === 'string') parts.push(obj.text)
        else if (obj.type === 'image') parts.push('[图片]')
        else parts.push(JSON.stringify(obj))
      }
    }
    return parts.join('\n')
  }
  if (content == null) return ''
  try {
    return JSON.stringify(content, null, 2)
  } catch {
    return String(content)
  }
}

/** 读取 nvm 安装的 Node 版本目录（默认版本优先，其余按版本号降序） */
function collectNvmNodeBinDirs(home: string): string[] {
  const nvmDir = path.join(home, '.nvm')
  const versionsDir = path.join(nvmDir, 'versions', 'node')
  const isDir = (dir: string): boolean => {
    try {
      return fs.statSync(dir).isDirectory()
    } catch {
      return false
    }
  }
  let versions: string[] = []
  try {
    versions = fs.readdirSync(versionsDir).filter((name) => /^v?\d/.test(name))
  } catch {
    return []
  }
  const parseVersion = (name: string): number[] =>
    name.replace(/^v/, '').split('.').map((part) => Number(part) || 0)
  versions.sort((a, b) => {
    const pa = parseVersion(a)
    const pb = parseVersion(b)
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const diff = (pb[i] ?? 0) - (pa[i] ?? 0)
      if (diff !== 0) return diff
    }
    return 0
  })
  let preferred: string | undefined
  try {
    const alias = fs.readFileSync(path.join(nvmDir, 'alias', 'default'), 'utf8').trim()
    if (/^v?\d+(?:\.\d+)*$/.test(alias)) {
      const normalized = alias.startsWith('v') ? alias : `v${alias}`
      preferred = versions.find((name) => name === normalized)
    }
  } catch {
    preferred = undefined
  }
  const ordered = preferred ? [preferred, ...versions.filter((v) => v !== preferred)] : versions
  return ordered
    .map((version) => path.join(versionsDir, version, 'bin'))
    .filter((dir) => isDir(dir))
}

export function buildClaudeEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') env[key] = value
  }
  const home = os.homedir()
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming')
    const extraPaths = [
      path.join(home, '.local', 'bin'),
      path.join(home, '.claude', 'local'),
      path.join(appData, 'npm')
    ]
    if (process.env.NVM_SYMLINK) extraPaths.unshift(process.env.NVM_SYMLINK)
    // Windows 环境变量键不区分大小写，避免同时出现 Path 与 PATH 两个键
    const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'Path'
    const current = env[pathKey] || ''
    const merged = [...extraPaths, ...current.split(path.delimiter)]
    env[pathKey] = [...new Set(merged.filter(Boolean))].join(path.delimiter)
    return env
  }
  // GUI 启动的应用拿不到交互式 shell 里 nvm 注入的 PATH，这里主动补齐 nvm 的 Node/pnpm
  const extraPaths = [
    ...collectNvmNodeBinDirs(home),
    path.join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(home, '.claude', 'local')
  ]
  const current = env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin'
  const merged = [...extraPaths, ...current.split(':')]
  env.PATH = [...new Set(merged.filter(Boolean))].join(':')
  return env
}
