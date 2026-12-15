<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import {
  AlertTriangle,
  ChevronDown,
  Folder,
  Loader2,
  Sparkles,
  X
} from 'lucide-vue-next'
import type { PermissionMode } from '@shared/types'
import {
  activeMessages,
  activeRunning,
  activeSession,
  activeWorkspace,
  loadSession,
  setModel,
  setPermissionMode,
  state
} from '../store'
import MessageItem from './MessageItem.vue'
import Composer from './Composer.vue'

const scroller = ref<HTMLDivElement | null>(null)
let stickToBottom = true

const models = [
  { value: '', label: '默认模型' },
  { value: 'opus', label: 'Opus' },
  { value: 'sonnet', label: 'Sonnet' },
  { value: 'haiku', label: 'Haiku' }
]

const permissionModes: Array<{ value: PermissionMode; label: string }> = [
  { value: 'default', label: '标准模式' },
  { value: 'acceptEdits', label: '自动接受编辑' },
  { value: 'plan', label: '计划模式' }
]

const examples = [
  '介绍一下这个项目的结构和主要模块',
  '查看当前 git 状态和未提交的改动',
  '运行测试并修复发现的问题'
]

const messageList = activeMessages
const streamingIndex = computed(() => {
  if (!activeRunning.value) return -1
  return messageList.value.length - 1
})

const showWelcome = computed(
  () => Boolean(activeSession.value) && messageList.value.length === 0
)

// 用一个轻量指纹跟踪最后一条消息的变化，驱动流式输出时的自动滚动
const activityKey = computed<string>(() => {
  const list = messageList.value
  if (list.length === 0) return '0'
  const last = list[list.length - 1]
  let size = 0
  for (const block of last.blocks) {
    if (block.type === 'text') size += block.text.length
    else if (block.type === 'thinking') size += block.thinking.length
    else size += (block.result?.length ?? 0) + Object.keys(block.input).length + 1
  }
  return `${list.length}:${last.id}:${size}`
})

function scrollToBottom(): void {
  const el = scroller.value
  if (el) el.scrollTop = el.scrollHeight
}

function onScroll(): void {
  const el = scroller.value
  if (!el) return
  stickToBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 100
}

watch(activityKey, () => {
  if (stickToBottom) void nextTick(scrollToBottom)
})

watch(
  () => state.activeSessionId,
  (id) => {
    stickToBottom = true
    if (id) void loadSession(id)
    void nextTick(scrollToBottom)
  }
)

function onSent(): void {
  stickToBottom = true
  void nextTick(scrollToBottom)
}

function onModelChange(event: Event): void {
  const value = (event.target as HTMLSelectElement).value
  void setModel(value)
}

function onPermissionModeChange(event: Event): void {
  const value = (event.target as HTMLSelectElement).value as PermissionMode
  void setPermissionMode(value)
}

function dismissError(): void {
  const id = state.activeSessionId
  if (id && state.sessions[id]) state.sessions[id].error = undefined
}

function useExample(text: string): void {
  const id = state.activeSessionId
  if (!id) return
  state.drafts[id] = text
}
</script>

<template>
  <div class="chat-view">
    <header v-if="activeSession" class="chat-header">
      <div class="header-title">
        <Folder :size="15" class="header-folder" />
        <span class="header-ws">{{ activeWorkspace?.name ?? '工作区' }}</span>
        <span class="header-sep">/</span>
        <span class="header-session">{{ activeSession.title }}</span>
      </div>

      <div class="header-controls">
        <span v-if="activeRunning" class="running-pill">
          <Loader2 :size="12" class="spin" />
          运行中
        </span>
        <div class="select-wrap" title="切换模型（对后续消息生效）">
          <select class="header-select" :value="activeSession.model ?? ''" @change="onModelChange">
            <option v-for="m in models" :key="m.value" :value="m.value">{{ m.label }}</option>
          </select>
          <ChevronDown :size="13" class="select-chevron" />
        </div>
        <div class="select-wrap" title="工具调用权限模式">
          <select
            class="header-select"
            :value="activeSession.permissionMode"
            @change="onPermissionModeChange"
          >
            <option v-for="mode in permissionModes" :key="mode.value" :value="mode.value">
              {{ mode.label }}
            </option>
          </select>
          <ChevronDown :size="13" class="select-chevron" />
        </div>
      </div>
    </header>

    <div v-if="!state.ready" class="placeholder">
      <Loader2 :size="22" class="spin" />
    </div>

    <div v-else-if="!activeSession" class="placeholder">
      <div class="placeholder-icon">
        <Sparkles :size="26" />
      </div>
      <h1>Claude Workbench</h1>
      <p v-if="state.workspaces.length === 0">
        先在左侧添加一个本地工作区文件夹，然后新建对话。
      </p>
      <p v-else>从左侧选择一个对话，或点击工作区旁的 + 新建对话。</p>
    </div>

    <template v-else>
      <div v-if="!state.claudePath" class="banner warning">
        <AlertTriangle :size="15" />
        <div class="banner-text">
          未找到 <code>claude</code> CLI。请先安装 Claude Code 并确认 <code>claude</code> 在 PATH 中，再重启应用。
        </div>
      </div>

      <div v-if="activeSession.error" class="banner error">
        <AlertTriangle :size="15" />
        <div class="banner-text">{{ activeSession.error }}</div>
        <button class="banner-close" title="关闭" @click="dismissError">
          <X :size="14" />
        </button>
      </div>

      <div v-if="showWelcome" class="welcome">
        <div class="welcome-icon">
          <Sparkles :size="24" />
        </div>
        <h2>开始新的对话</h2>
        <p>
          Claude 会在工作区
          <code class="welcome-path">{{ activeWorkspace?.path }}</code>
          中运行工具与命令。
        </p>
        <div class="chips">
          <button v-for="ex in examples" :key="ex" class="chip" @click="useExample(ex)">
            {{ ex }}
          </button>
        </div>
      </div>

      <div v-else ref="scroller" class="messages-scroll" @scroll="onScroll">
        <div class="messages-inner">
          <MessageItem
            v-for="(msg, idx) in messageList"
            :key="msg.id"
            :message="msg"
            :streaming="idx === streamingIndex"
          />
        </div>
      </div>

      <Composer @sent="onSent" />
    </template>
  </div>
</template>

<style scoped>
.chat-view {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.chat-header {
  height: 52px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 0 18px 0 20px;
  border-bottom: 1px solid var(--border);
  -webkit-app-region: drag;
  background: var(--bg);
}

.header-title {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  font-size: 13px;
}

.header-folder {
  color: #c8a27e;
  flex-shrink: 0;
}

.header-ws {
  color: var(--text-secondary);
  font-weight: 600;
  white-space: nowrap;
}

.header-sep {
  color: var(--text-muted);
}

.header-session {
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.header-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
  -webkit-app-region: no-drag;
}

.running-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  color: var(--accent);
  background: var(--accent-soft);
  padding: 3px 8px;
  border-radius: 999px;
}

.select-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
}

.header-select {
  appearance: none;
  -webkit-appearance: none;
  background: transparent;
  border: 1px solid var(--border);
  border-radius: 8px;
  color: var(--text-secondary);
  font-size: 12px;
  padding: 5px 26px 5px 10px;
  cursor: pointer;
  outline: none;
  transition: border-color 0.12s, color 0.12s, background 0.12s;
}

.header-select:hover {
  border-color: var(--border-strong);
  color: var(--text);
  background: var(--bg-hover);
}

.header-select:focus {
  border-color: rgba(217, 119, 87, 0.55);
}

.header-select option {
  background: #2a2927;
  color: var(--text);
}

.select-chevron {
  position: absolute;
  right: 8px;
  pointer-events: none;
  color: var(--text-muted);
}

.placeholder {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  text-align: center;
  padding: 40px;
  gap: 6px;
}

.placeholder-icon {
  width: 56px;
  height: 56px;
  border-radius: 16px;
  background: var(--accent-soft);
  color: var(--accent);
  display: flex;
  align-items: center;
  justify-content: center;
  margin-bottom: 10px;
}

.placeholder h1 {
  margin: 0;
  font-size: 20px;
  font-weight: 600;
  color: var(--text);
}

.placeholder p {
  margin: 2px 0 0;
  font-size: 13px;
  max-width: 380px;
  line-height: 1.7;
}

.banner {
  flex-shrink: 0;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin: 12px 24px 0;
  padding: 9px 12px;
  border-radius: 9px;
  font-size: 12.5px;
  line-height: 1.55;
}

.banner svg {
  flex-shrink: 0;
  margin-top: 1px;
}

.banner.warning {
  background: rgba(217, 164, 65, 0.1);
  border: 1px solid rgba(217, 164, 65, 0.3);
  color: #e5c27c;
}

.banner.error {
  background: var(--danger-soft);
  border: 1px solid rgba(231, 115, 115, 0.3);
  color: #efb3b3;
}

.banner-text {
  flex: 1;
  min-width: 0;
  word-break: break-word;
  white-space: pre-wrap;
}

.banner-text code {
  font-family: var(--font-mono);
  background: rgba(255, 255, 255, 0.08);
  padding: 1px 4px;
  border-radius: 4px;
}

.banner-close {
  width: 22px;
  height: 22px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: inherit;
  opacity: 0.75;
  flex-shrink: 0;
}

.banner-close:hover {
  opacity: 1;
  background: rgba(255, 255, 255, 0.08);
}

.welcome {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 32px;
}

.welcome-icon {
  width: 52px;
  height: 52px;
  border-radius: 15px;
  background: var(--accent-soft);
  color: var(--accent);
  display: flex;
  align-items: center;
  justify-content: center;
  margin-bottom: 14px;
}

.welcome h2 {
  margin: 0 0 6px;
  font-size: 19px;
  font-weight: 600;
}

.welcome p {
  margin: 0;
  font-size: 13px;
  color: var(--text-secondary);
  line-height: 1.7;
  max-width: 520px;
}

.welcome-path {
  font-family: var(--font-mono);
  font-size: 11.5px;
  background: rgba(255, 255, 255, 0.07);
  padding: 1px 5px;
  border-radius: 4px;
  word-break: break-all;
}

.chips {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
  margin-top: 22px;
  max-width: 620px;
}

.chip {
  padding: 7px 12px;
  border-radius: 999px;
  border: 1px solid var(--border-strong);
  background: rgba(255, 255, 255, 0.025);
  color: var(--text-secondary);
  font-size: 12.5px;
  transition: background 0.12s, color 0.12s, border-color 0.12s;
}

.chip:hover {
  background: var(--bg-hover);
  color: var(--text);
  border-color: rgba(255, 255, 255, 0.25);
}

.messages-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 20px 24px 8px;
}

.messages-inner {
  max-width: 880px;
  margin: 0 auto;
}

.spin {
  animation: spin 1s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
