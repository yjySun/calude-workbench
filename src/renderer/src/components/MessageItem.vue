<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileText,
  Loader2,
  Pencil,
  RotateCcw,
  Sparkles
} from 'lucide-vue-next'
import type { ChatMessage } from '@shared/types'
import {
  activeRunning,
  activeWorkspace,
  beginEditMessage,
  openFilePreview,
  sendMessage,
  state
} from '../store'
import {
  looksLikeAbsolutePath,
  looksLikeRelativeFilePath,
  normalizeFilePath,
  stripTrailingPunctuation
} from '../fileLinks'
import ImageViewer from './ImageViewer.vue'
import Markdown from './Markdown.vue'
import ToolCard from './ToolCard.vue'
import { formatMessageFullTime, formatMessageTime } from '../time'

const props = defineProps<{
  message: ChatMessage
  streaming: boolean
}>()

const emit = defineEmits<{ (e: 'resent'): void }>()

const openThinking = reactive<Record<number, boolean>>({})
const copied = ref(false)
const previewSrc = ref('')

const isUser = computed(() => props.message.role === 'user')

const userTime = computed(() => formatMessageTime(props.message.createdAt))
const userTimeFull = computed(() => formatMessageFullTime(props.message.createdAt))

const userImages = computed(() => props.message.images ?? [])
const userFiles = computed(() => props.message.files ?? [])

const userText = computed(() => {
  return props.message.blocks
    .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
})

interface UserTextSegment {
  text: string
  file?: string
}

/** 把用户消息中的 @文件路径 或文件路径识别为可点击的预览链接 */
const userTextSegments = computed<UserTextSegment[]>(() => {
  const value = userText.value
  if (!value) return []
  const workspaceId = activeWorkspace.value?.id
  const files = new Set(
    (workspaceId ? state.files[workspaceId] ?? [] : []).filter((p) => !p.endsWith('/'))
  )
  const segments: UserTextSegment[] = []
  const regex = /(^|\s)(@?[^\s]+)/g
  let lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = regex.exec(value)) !== null) {
    const raw = match[2]
    const isMention = raw.startsWith('@')
    const core = stripTrailingPunctuation(raw)
    const suffix = raw.slice(core.length)
    const base = isMention ? core.slice(1) : core
    const file = normalizeFilePath(base)
    if (!file) continue
    const known =
      files.has(file) || looksLikeAbsolutePath(file) || looksLikeRelativeFilePath(file)
    if (!known) continue
    const tokenStart = match.index + match[1].length
    if (tokenStart > lastIndex) segments.push({ text: value.slice(lastIndex, tokenStart) })
    segments.push({ text: core, file })
    if (suffix) segments.push({ text: suffix })
    lastIndex = tokenStart + raw.length
  }
  if (lastIndex < value.length) segments.push({ text: value.slice(lastIndex) })
  return segments.length > 0 ? segments : [{ text: value }]
})

function openMention(file: string): void {
  void openFilePreview(activeWorkspace.value?.id, file)
}

function isThinkingOpen(index: number): boolean {
  if (openThinking[index] !== undefined) return openThinking[index]
  return props.streaming && index === props.message.blocks.length - 1
}

function toggleThinking(index: number): void {
  openThinking[index] = !isThinkingOpen(index)
}

const errorText = computed(() => {
  if (!props.message.isError && !props.message.errorText) return ''
  return props.message.errorText || '本轮执行出错'
})

interface MetaPart {
  text: string
  /** 悬停时展示的完整日期时间 */
  title?: string
}

const metaParts = computed<MetaPart[]>(() => {
  if (props.streaming) return []
  const parts: MetaPart[] = []
  const timeText = formatMessageTime(props.message.createdAt)
  if (timeText) {
    parts.push({
      text: timeText,
      title: formatMessageFullTime(props.message.createdAt)
    })
  }
  if (props.message.durationMs !== undefined) {
    parts.push({ text: `${(props.message.durationMs / 1000).toFixed(1)}s` })
  }
  if (props.message.costUsd !== undefined) {
    parts.push({ text: `$${props.message.costUsd.toFixed(4)}` })
  }
  if (props.message.stopReason === 'interrupted') parts.push({ text: '已停止' })
  return parts
})

const hasCopyableText = computed(() =>
  props.message.blocks.some((b) => b.type === 'text' && b.text.trim().length > 0)
)

async function copyText(): Promise<void> {
  const text = props.message.blocks
    .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('\n\n')
  if (!text) return
  await window.api.copyText(text)
  copied.value = true
  setTimeout(() => {
    copied.value = false
  }, 1600)
}

async function copyUserText(): Promise<void> {
  const text = userText.value
  if (!text) return
  await window.api.copyText(text)
  copied.value = true
  setTimeout(() => {
    copied.value = false
  }, 1600)
}

const resending = ref(false)

const canResend = computed(
  () =>
    !activeRunning.value &&
    (userText.value.trim().length > 0 || userImages.value.length > 0 || userFiles.value.length > 0)
)

async function resendMessage(): Promise<void> {
  if (!canResend.value || resending.value) return
  resending.value = true
  try {
    const ok = await sendMessage(userText.value, userImages.value, userFiles.value)
    if (ok) emit('resent')
  } finally {
    resending.value = false
  }
}

const isEditing = computed(
  () =>
    state.editingMessage?.sessionId === state.activeSessionId &&
    state.editingMessage?.messageId === props.message.id
)

function startEdit(): void {
  const sessionId = state.activeSessionId
  if (!sessionId || !canResend.value) return
  beginEditMessage(sessionId, props.message.id)
}
</script>

<template>
  <div class="message" :class="[isUser ? 'user' : 'assistant', { editing: isEditing }]">
    <template v-if="isUser">
      <div class="user-main">
        <span v-if="userTime" class="user-time" :title="userTimeFull">{{ userTime }}</span>
        <div class="user-row">
          <div class="user-actions">
            <button
              v-if="userText.trim().length > 0"
              class="user-action-btn"
              title="复制问题"
              @click="copyUserText"
            >
              <Check v-if="copied" :size="13" />
              <Copy v-else :size="13" />
            </button>
            <button
              v-if="userText.trim().length > 0 || userImages.length > 0 || userFiles.length > 0"
              class="user-action-btn"
              :class="{ disabled: !canResend }"
              :title="activeRunning ? '当前对话执行中，完成后可重新发送' : '重新发送'"
              @click="resendMessage"
            >
              <Loader2 v-if="resending" :size="13" class="spin" />
              <RotateCcw v-else :size="13" />
            </button>
            <button
              v-if="userText.trim().length > 0 || userImages.length > 0 || userFiles.length > 0"
              class="user-action-btn"
              :class="{ disabled: !canResend }"
              :title="activeRunning ? '当前对话执行中，完成后可编辑' : '编辑并重新发送'"
              @click="startEdit"
            >
              <Pencil :size="13" />
            </button>
          </div>
          <div
            class="user-bubble"
            :class="{ 'with-attachments': userImages.length > 0 || userFiles.length > 0 }"
          >
            <div v-if="userImages.length > 0" class="user-images">
              <button
                v-for="img in userImages"
                :key="img.id"
                type="button"
                class="user-image-btn"
                title="点击预览图片"
                @click="previewSrc = img.dataUrl"
              >
                <img :src="img.dataUrl" :alt="img.name || '图片'" />
              </button>
            </div>
            <div v-if="userFiles.length > 0" class="user-files">
              <button
                v-for="file in userFiles"
                :key="file.id"
                type="button"
                class="user-file-chip"
                :title="`点击预览 ${file.path}`"
                @click="openMention(file.path)"
              >
                <FileText :size="13" />
                <span class="user-file-name">{{ file.name }}</span>
              </button>
            </div>
            <div v-if="userText.trim().length > 0" class="user-text">
              <template v-for="(seg, i) in userTextSegments" :key="i">
                <button
                  v-if="seg.file"
                  type="button"
                  class="user-mention"
                  :title="`点击预览 ${seg.file}`"
                  @click="openMention(seg.file)"
                >
                  {{ seg.text }}
                </button>
                <template v-else>{{ seg.text }}</template>
              </template>
            </div>
          </div>
        </div>
        <ImageViewer v-if="previewSrc" :src="previewSrc" @close="previewSrc = ''" />
      </div>
    </template>

    <template v-else>
      <div class="avatar">
        <Sparkles :size="14" />
      </div>
      <div class="assistant-body">
        <button v-if="hasCopyableText" class="copy-btn" title="复制回答" @click="copyText">
          <Check v-if="copied" :size="13" />
          <Copy v-else :size="13" />
        </button>

        <template v-for="(block, index) in message.blocks" :key="index">
          <template v-if="block.type === 'thinking'">
            <div v-if="block.thinking.trim().length > 0" class="thinking">
              <button class="thinking-header" @click="toggleThinking(index)">
                <ChevronDown v-if="isThinkingOpen(index)" :size="13" />
                <ChevronRight v-else :size="13" />
                <span>思考过程</span>
                <span class="thinking-len">{{ block.thinking.length }} 字</span>
              </button>
              <div v-if="isThinkingOpen(index)" class="thinking-content">{{ block.thinking }}</div>
            </div>
          </template>

          <Markdown v-else-if="block.type === 'text'" :content="block.text" class="msg-text" />

          <ToolCard v-else :block="block" />
        </template>

        <div v-if="errorText" class="error-box">
          <AlertTriangle :size="15" />
          <span>{{ errorText }}</span>
        </div>

        <div v-if="!streaming && message.blocks.length === 0 && !errorText" class="empty-reply">
          （无内容）
        </div>

        <div v-if="metaParts.length > 0" class="meta-row">
          <span
            v-for="(part, i) in metaParts"
            :key="i"
            class="meta-part"
            :title="part.title"
          >{{ part.text }}</span>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.message {
  display: flex;
  margin: 0 0 18px;
  width: 100%;
}

.message.user {
  justify-content: flex-end;
}

.user-main {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 4px;
  min-width: 0;
  max-width: 82%;
}

.user-time {
  padding-right: 4px;
  font-size: 11px;
  line-height: 1.2;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  user-select: none;
}

.user-row {
  display: flex;
  align-items: flex-start;
  gap: 4px;
  max-width: 100%;
  min-width: 0;
}

.user-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  margin-top: 4px;
  flex-shrink: 0;
}

.user-action-btn {
  width: 24px;
  height: 24px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  opacity: 0;
  flex-shrink: 0;
  transition: opacity 0.12s, background 0.12s, color 0.12s;
}

.message.user:hover .user-action-btn {
  opacity: 1;
}

.user-action-btn:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.user-action-btn.disabled {
  cursor: default;
  opacity: 0.35;
}

.message.user:hover .user-action-btn.disabled {
  opacity: 0.35;
}

.user-action-btn.disabled:hover {
  background: transparent;
  color: var(--text-muted);
}

.spin {
  animation: spin 1s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

.user-bubble {
  max-width: 100%;
  min-width: 0;
  padding: 10px 14px;
  border-radius: 14px 14px 4px 14px;
  background: var(--user-bubble-bg);
  color: var(--text);
  font-size: 14px;
  line-height: 1.65;
  word-break: break-word;
  user-select: text;
}

.message.user.editing .user-bubble {
  box-shadow: 0 0 0 2px var(--accent-ring);
}

.user-bubble.with-attachments {
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.user-images {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.user-files {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.user-file-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 260px;
  padding: 4px 9px;
  border-radius: 8px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  color: var(--text-secondary);
  cursor: pointer;
  transition: border-color 0.12s, color 0.12s;
}

.user-file-chip:hover {
  border-color: var(--accent-border);
  color: var(--text);
}

.user-file-chip svg {
  flex-shrink: 0;
  color: var(--text-muted);
}

.user-file-name {
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.4;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.user-image-btn {
  display: block;
  padding: 0;
  border-radius: 10px;
  overflow: hidden;
  cursor: zoom-in;
  flex-shrink: 0;
  transition: opacity 0.12s;
}

.user-image-btn:hover {
  opacity: 0.88;
}

.user-image-btn img {
  display: block;
  max-width: 260px;
  max-height: 260px;
  width: auto;
  height: auto;
  object-fit: contain;
  border-radius: 10px;
}

.user-text {
  white-space: pre-wrap;
  padding: 0 4px;
  user-select: text;
}

.user-mention {
  display: inline;
  padding: 0 2px;
  border-radius: 4px;
  background: var(--accent-soft);
  color: var(--accent-strong);
  font-family: var(--font-mono);
  font-size: 0.92em;
  cursor: pointer;
  transition: background 0.12s;
}

.user-mention:hover {
  background: var(--accent-border);
}

.user-bubble.with-attachments .user-text {
  padding: 3px 6px 4px;
}

.message.assistant {
  gap: 12px;
  align-items: flex-start;
}

.avatar {
  width: 26px;
  height: 26px;
  border-radius: 8px;
  background: var(--accent-soft);
  color: var(--accent);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  margin-top: 1px;
}

.assistant-body {
  flex: 1;
  min-width: 0;
  position: relative;
  padding-right: 4px;
}

.msg-text {
  margin-bottom: 4px;
}

.copy-btn {
  position: absolute;
  top: 0;
  right: 0;
  width: 26px;
  height: 26px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  opacity: 0;
  transition: opacity 0.12s, background 0.12s, color 0.12s;
  background: var(--bg-content);
}

.assistant-body:hover .copy-btn {
  opacity: 1;
}

.copy-btn:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.thinking {
  margin: 2px 0 8px;
  border-left: 2px solid var(--border-strong);
  padding-left: 10px;
}

.thinking-header {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--text-muted);
  padding: 2px 0;
}

.thinking-header:hover {
  color: var(--text-secondary);
}

.thinking-len {
  opacity: 0.75;
}

.thinking-content {
  margin-top: 4px;
  font-size: 12.5px;
  line-height: 1.65;
  color: var(--text-muted);
  white-space: pre-wrap;
  word-break: break-word;
  user-select: text;
  max-height: 320px;
  overflow-y: auto;
}

.error-box {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin: 8px 0 4px;
  padding: 10px 12px;
  border-radius: 9px;
  background: var(--danger-soft);
  border: 1px solid var(--danger-border);
  color: var(--danger-text);
  font-size: 13px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
}

.error-box svg {
  flex-shrink: 0;
  margin-top: 2px;
}

.empty-reply {
  font-size: 12.5px;
  color: var(--text-muted);
  padding: 2px 0;
}

.meta-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
  font-size: 11px;
  color: var(--text-muted);
}

.meta-part + .meta-part::before {
  content: '·';
  margin-right: 8px;
  opacity: 0.7;
}
</style>
