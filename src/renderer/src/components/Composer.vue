<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { ArrowUp, Folder, Square } from 'lucide-vue-next'
import {
  activeRunning,
  activeWorkspace,
  sendMessage,
  state,
  stopSession
} from '../store'

const emit = defineEmits<{ (e: 'sent'): void }>()

const textareaRef = ref<HTMLTextAreaElement | null>(null)

const sessionId = computed(() => state.activeSessionId ?? '')

const text = computed<string>({
  get: () => (sessionId.value ? state.drafts[sessionId.value] ?? '' : ''),
  set: (value: string) => {
    if (sessionId.value) state.drafts[sessionId.value] = value
  }
})

const canSend = computed(() => text.value.trim().length > 0 && !activeRunning.value)

function resize(): void {
  const el = textareaRef.value
  if (!el) return
  el.style.height = 'auto'
  el.style.height = `${Math.min(el.scrollHeight, 220)}px`
}

async function submit(): Promise<void> {
  const id = state.activeSessionId
  if (!id || activeRunning.value) return
  const content = text.value.trim()
  if (!content) return
  const ok = await sendMessage(content)
  if (ok) {
    text.value = ''
    emit('sent')
  }
  await nextTick()
  resize()
  textareaRef.value?.focus()
}

async function stop(): Promise<void> {
  await stopSession()
  textareaRef.value?.focus()
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Enter') return
  if (event.shiftKey || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  void submit()
}

watch(text, () => {
  void nextTick(resize)
})

watch(sessionId, () => {
  void nextTick(() => {
    resize()
    textareaRef.value?.focus()
  })
})

onMounted(() => {
  resize()
  textareaRef.value?.focus()
})
</script>

<template>
  <div class="composer-wrap">
    <div class="composer" :class="{ focused: false }">
      <textarea
        ref="textareaRef"
        v-model="text"
        class="composer-input"
        rows="1"
        placeholder="输入消息，让 Claude 在工作区中执行任务…"
        spellcheck="false"
        @keydown="onKeydown"
      ></textarea>
      <div class="composer-actions">
        <button
          v-if="activeRunning"
          class="action-btn stop"
          title="停止当前任务"
          @click="stop"
        >
          <Square :size="14" fill="currentColor" />
        </button>
        <button
          v-else
          class="action-btn send"
          :disabled="!canSend"
          title="发送 (Enter)"
          @click="submit"
        >
          <ArrowUp :size="16" />
        </button>
      </div>
    </div>
    <div class="composer-footer">
      <span class="hint">Enter 发送 · Shift+Enter 换行</span>
      <span v-if="activeWorkspace" class="cwd" :title="activeWorkspace.path">
        <Folder :size="12" />
        <span class="cwd-path">{{ activeWorkspace.path }}</span>
      </span>
    </div>
  </div>
</template>

<style scoped>
.composer-wrap {
  flex-shrink: 0;
  padding: 6px 24px 14px;
}

.composer {
  max-width: 880px;
  margin: 0 auto;
  display: flex;
  align-items: flex-end;
  gap: 8px;
  padding: 10px 10px 10px 16px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  border-radius: 16px;
  box-shadow: 0 6px 24px rgba(0, 0, 0, 0.18);
  transition: border-color 0.15s ease;
}

.composer:focus-within {
  border-color: rgba(217, 119, 87, 0.55);
}

.composer-input {
  flex: 1;
  min-height: 24px;
  max-height: 220px;
  border: none;
  outline: none;
  background: transparent;
  resize: none;
  font-size: 14px;
  line-height: 1.6;
  color: var(--text);
  padding: 3px 0;
}

.composer-input::placeholder {
  color: var(--text-muted);
}

.composer-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  padding-bottom: 1px;
  flex-shrink: 0;
}

.action-btn {
  width: 32px;
  height: 32px;
  border-radius: 10px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition: background 0.12s, opacity 0.12s;
}

.action-btn.send {
  background: var(--accent);
  color: #fff8f4;
}

.action-btn.send:hover:not(:disabled) {
  background: var(--accent-hover);
}

.action-btn.send:disabled {
  background: rgba(255, 255, 255, 0.09);
  color: var(--text-muted);
}

.action-btn.stop {
  background: rgba(231, 115, 115, 0.16);
  border: 1px solid rgba(231, 115, 115, 0.4);
  color: var(--danger);
}

.action-btn.stop:hover {
  background: rgba(231, 115, 115, 0.26);
}

.composer-footer {
  max-width: 880px;
  margin: 7px auto 0;
  padding: 0 6px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  font-size: 11px;
  color: var(--text-muted);
  min-width: 0;
}

.hint {
  flex-shrink: 0;
}

.cwd {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}

.cwd svg {
  flex-shrink: 0;
  opacity: 0.8;
}

.cwd-path {
  font-family: var(--font-mono);
  font-size: 10.5px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>
