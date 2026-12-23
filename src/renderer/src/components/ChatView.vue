<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { AlertTriangle, Folder, GitCompareArrows, History, Loader2, Search, Sparkles, SquareTerminal, X } from 'lucide-vue-next'
import {
  activeMessages,
  activeRunning,
  activeSession,
  activeWorkspace,
  loadSession,
  loadWorkspaceFiles,
  openFolder,
  state,
  toggleGitTimeline,
  toggleSourceControl,
  toggleTerminalPanel
} from '../store'
import type { Block, ChatMessage, ToolUseBlock } from '@shared/types'
import MessageItem from './MessageItem.vue'
import MessageRail from './MessageRail.vue'
import ChatSearch from './ChatSearch.vue'
import Composer from './Composer.vue'
import QuestionPanel from './QuestionPanel.vue'
import BranchSwitcher from './BranchSwitcher.vue'
import TurnStatus from './TurnStatus.vue'

const scroller = ref<HTMLDivElement | null>(null)
let stickToBottom = true
const searchShortcutTitle =
  window.api?.platform === 'darwin' ? '搜索对话内容（⌘F）' : '搜索对话内容（Ctrl+F）'
const terminalShortcutTitle = '打开/关闭终端（Ctrl + `）'
const sourceControlShortcutTitle =
  window.api?.platform === 'darwin'
    ? '源代码管理：查看未提交的改动（⌘⇧G）'
    : '源代码管理：查看未提交的改动（Ctrl+Shift+G）'
const gitTimelineShortcutTitle =
  window.api?.platform === 'darwin'
    ? 'Git 时间线：查看提交历史（⌘⇧H）'
    : 'Git 时间线：查看提交历史（Ctrl+Shift+H）'

const gitChangedCount = computed<number>(() => {
  const id = activeWorkspace.value?.id
  if (!id) return 0
  const git = state.git[id]
  return git?.isGit ? git.changedFiles : 0
})

const examples = [
  '介绍一下这个项目的结构和主要模块',
  '查看当前 git 状态和未提交的改动',
  '运行测试并修复发现的问题'
]

const messageList = activeMessages
const activeQuestion = computed(() => {
  const id = state.activeSessionId
  if (!id) return null
  return state.questions.find((q) => q.sessionId === id) ?? null
})
const streamingIndex = computed(() => {
  if (!activeRunning.value) return -1
  // 运行中用户可能追加新消息，流式中的助手消息不一定在列表末尾
  for (let i = messageList.value.length - 1; i >= 0; i--) {
    if (messageList.value[i].role === 'assistant') return i
  }
  return -1
})

const showWelcome = computed(
  () => Boolean(activeSession.value) && messageList.value.length === 0
)

function blockHasVisibleContent(block: Block): boolean {
  if (block.type === 'text') return block.text.trim().length > 0
  if (block.type === 'thinking') return block.thinking.trim().length > 0
  return true
}

function messageHasVisibleContent(message: ChatMessage): boolean {
  if (message.isError || message.errorText) return true
  return message.blocks.some(blockHasVisibleContent)
}

interface TurnStatusInfo {
  phase: 'waiting' | 'tool' | 'processing' | 'writing'
  toolName?: string
  toolCount?: number
  startedAt?: number
  showAvatar: boolean
}

// 运行中但暂时没有可见输出时，在消息流末尾展示等待/执行状态，避免看起来像卡住
const turnStatus = computed<TurnStatusInfo | null>(() => {
  if (!activeRunning.value) return null
  if (activeQuestion.value) return null
  const sid = state.activeSessionId
  if (sid && state.permissions.some((p) => p.sessionId === sid)) return null
  const list = messageList.value
  let lastUserIdx = -1
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].role === 'user') {
      lastUserIdx = i
      break
    }
  }
  const startedAt = lastUserIdx >= 0 ? list[lastUserIdx].createdAt : undefined
  let lastAssistant: ChatMessage | null = null
  let hasVisible = false
  const runningTools: ToolUseBlock[] = []
  for (let i = lastUserIdx + 1; i < list.length; i++) {
    const msg = list[i]
    if (msg.role !== 'assistant') continue
    lastAssistant = msg
    if (messageHasVisibleContent(msg)) hasVisible = true
    for (const block of msg.blocks) {
      if (block.type === 'tool_use' && block.status === 'running') runningTools.push(block)
    }
  }
  if (!lastAssistant || !hasVisible) {
    return { phase: 'waiting', startedAt, showAvatar: true }
  }
  // 多个工具 / 子 agent 并行时，只要还有未完成的就展示执行中状态
  // （不能只看最后一个块：排在前面的子 agent 可能仍在运行）
  if (runningTools.length > 0) {
    return {
      phase: 'tool',
      toolName: runningTools[runningTools.length - 1].name,
      toolCount: runningTools.length,
      startedAt,
      showAvatar: false
    }
  }
  const lastBlock = lastAssistant.blocks[lastAssistant.blocks.length - 1]
  if (!lastBlock) return { phase: 'waiting', startedAt, showAvatar: false }
  if (lastBlock.type === 'text') {
    if (lastBlock.text.trim().length > 0) return null
    return { phase: 'writing', startedAt, showAvatar: false }
  }
  if (lastBlock.type === 'thinking') {
    if (lastBlock.thinking.trim().length > 0) return null
    return { phase: 'writing', startedAt, showAvatar: false }
  }
  return { phase: 'processing', startedAt, showAvatar: false }
})

// 用一个轻量指纹跟踪最后一条消息的变化，驱动流式输出时的自动滚动
const activityKey = computed<string>(() => {
  const list = messageList.value
  if (list.length === 0) return '0'
  const last = list[list.length - 1]
  // 运行中追加用户消息后，流式中的助手消息不在末尾，仍要让它的变化驱动自动滚动
  let streaming = last
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].role === 'assistant') {
      streaming = list[i]
      break
    }
  }
  let size = 0
  for (const block of streaming.blocks) {
    if (block.type === 'text') size += block.text.length
    else if (block.type === 'thinking') size += block.thinking.length
    else size += (block.result?.length ?? 0) + Object.keys(block.input).length + 1
  }
  return `${list.length}:${last.id}:${streaming.id}:${size}`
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

// 新的问卷出现时滚到底部，避免被消息挤出可视区
watch(
  () => activeQuestion.value?.requestId,
  (id) => {
    if (id) {
      stickToBottom = true
      void nextTick(scrollToBottom)
    }
  }
)

watch(
  () => state.activeSessionId,
  (id) => {
    stickToBottom = true
    closeSearch()
    if (id) void loadSession(id)
    void nextTick(scrollToBottom)
  }
)

// 让消息里的文件引用可被识别并点击预览
watch(
  () => activeWorkspace.value?.id,
  (id) => {
    if (id) void loadWorkspaceFiles(id)
  },
  { immediate: true }
)

function onSent(): void {
  stickToBottom = true
  void nextTick(scrollToBottom)
}

function onJump(): void {
  // 从右侧导航条跳转到历史消息时，暂停自动吸底，避免流式输出把视图拽回底部
  stickToBottom = false
}

// ---- 对话内容搜索 ----
const searchOpen = ref(false)
let flashTimer: ReturnType<typeof setTimeout> | null = null
let flashEl: HTMLElement | null = null
let searchHighlightValue: unknown = null

function openSearch(): void {
  if (!activeSession.value) return
  searchOpen.value = true
}

function clearSearchTextHighlight(): void {
  const highlights = (globalThis.CSS as unknown as { highlights?: { delete(name: string): void } })
    ?.highlights
  highlights?.delete('chat-search')
  searchHighlightValue = null
}

function closeSearch(): void {
  searchOpen.value = false
  clearSearchTextHighlight()
}

function applySearchTextHighlight(el: HTMLElement, query: string): void {
  clearSearchTextHighlight()
  const HighlightCtor = (
    window as unknown as { Highlight?: new (...ranges: Range[]) => unknown }
  ).Highlight
  const highlights = (
    globalThis.CSS as unknown as {
      highlights?: { set(name: string, value: unknown): void }
    }
  )?.highlights
  if (!HighlightCtor || !highlights) return
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
  if (tokens.length === 0) return

  const ranges: Range[] = []
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  let node: Node | null
  while ((node = walker.nextNode())) {
    const value = node.nodeValue ?? ''
    if (!value.trim()) continue
    const lower = value.toLowerCase()
    if (lower.length !== value.length) continue
    for (const token of tokens) {
      let from = 0
      while (ranges.length < 400) {
        const idx = lower.indexOf(token, from)
        if (idx < 0) break
        const range = document.createRange()
        range.setStart(node, idx)
        range.setEnd(node, idx + token.length)
        ranges.push(range)
        from = idx + token.length
      }
    }
  }
  if (ranges.length === 0) return
  searchHighlightValue = new HighlightCtor(...ranges)
  highlights.set('chat-search', searchHighlightValue)
}

function flashMessage(el: HTMLElement): void {
  if (flashEl) flashEl.classList.remove('search-flash')
  if (flashTimer) clearTimeout(flashTimer)
  // 同一元素重复定位时强制重新触发动画
  void el.offsetWidth
  el.classList.add('search-flash')
  flashEl = el
  flashTimer = setTimeout(() => {
    el.classList.remove('search-flash')
    flashEl = null
    flashTimer = null
  }, 1200)
}

function onSearchSelect(payload: { messageId: string; query: string }): void {
  const sc = scroller.value
  if (!sc) return
  const el = sc.querySelector<HTMLElement>(
    `[data-message-id="${CSS.escape(payload.messageId)}"]`
  )
  if (!el) return
  const elTop = el.getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop
  stickToBottom = false
  sc.scrollTo({ top: Math.max(0, elTop - 16), behavior: 'smooth' })
  flashMessage(el)
  applySearchTextHighlight(el, payload.query)
}

function onGlobalKeydown(e: KeyboardEvent): void {
  if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
    if (!activeSession.value) return
    e.preventDefault()
    searchOpen.value = true
  } else if (
    (e.metaKey || e.ctrlKey) &&
    e.shiftKey &&
    !e.altKey &&
    e.key.toLowerCase() === 'g'
  ) {
    // 与 VS Code 一致：⌘⇧G / Ctrl+Shift+G 打开源代码管理
    if (!activeWorkspace.value) return
    e.preventDefault()
    toggleSourceControl()
  } else if (
    (e.metaKey || e.ctrlKey) &&
    e.shiftKey &&
    !e.altKey &&
    e.key.toLowerCase() === 'h'
  ) {
    // ⌘⇧H / Ctrl+Shift+H 打开 Git 时间线
    if (!activeWorkspace.value) return
    e.preventDefault()
    toggleGitTimeline()
  } else if (
    e.ctrlKey &&
    !e.metaKey &&
    !e.altKey &&
    !e.shiftKey &&
    e.code === 'Backquote'
  ) {
    // 与 VS Code 一致：Ctrl + ` 开关终端面板
    if (!activeWorkspace.value) return
    e.preventDefault()
    toggleTerminalPanel()
  } else if (e.key === 'Escape' && searchOpen.value) {
    closeSearch()
  }
}

onMounted(() => {
  window.addEventListener('keydown', onGlobalKeydown)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onGlobalKeydown)
  if (flashTimer) clearTimeout(flashTimer)
  clearSearchTextHighlight()
})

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
        <button
          v-if="activeWorkspace"
          class="header-workspace"
          :title="`打开所在文件夹\n${activeWorkspace.path}`"
          @click="openFolder(activeWorkspace.path)"
        >
          <Folder :size="15" class="header-folder" />
          <span class="header-ws">{{ activeWorkspace.name ?? '工作区' }}</span>
        </button>
        <template v-else>
          <Folder :size="15" class="header-folder" />
          <span class="header-ws">工作区</span>
        </template>
        <BranchSwitcher v-if="activeWorkspace" :workspace-id="activeWorkspace.id" />
        <span class="header-sep">/</span>
        <span class="header-session">{{ activeSession.title }}</span>
      </div>

      <div class="header-controls">
        <button
          v-if="activeWorkspace"
          class="header-icon-btn sc-toggle"
          :class="{ active: state.sourceControlOpen }"
          :title="sourceControlShortcutTitle"
          @click="toggleSourceControl"
        >
          <GitCompareArrows :size="15" />
          <span v-if="gitChangedCount > 0" class="sc-badge-count">{{
            gitChangedCount > 99 ? '99+' : gitChangedCount
          }}</span>
        </button>
        <button
          v-if="activeWorkspace"
          class="header-icon-btn"
          :class="{ active: state.gitTimelineOpen }"
          :title="gitTimelineShortcutTitle"
          @click="toggleGitTimeline"
        >
          <History :size="15" />
        </button>
        <button
          v-if="activeWorkspace"
          class="header-icon-btn"
          :class="{ active: state.terminalOpen }"
          :title="terminalShortcutTitle"
          @click="toggleTerminalPanel"
        >
          <SquareTerminal :size="15" />
        </button>
        <button
          v-if="activeSession && messageList.length > 0"
          class="header-icon-btn"
          :title="searchShortcutTitle"
          @click="openSearch"
        >
          <Search :size="15" />
        </button>
        <span v-if="activeRunning" class="running-pill">
          <Loader2 :size="12" class="spin" />
          运行中
        </span>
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
          <button
            class="welcome-path"
            :title="`打开所在文件夹\n${activeWorkspace?.path}`"
            @click="openFolder(activeWorkspace?.path)"
          >{{ activeWorkspace?.path }}</button>
          中运行工具与命令。
        </p>
        <div class="chips">
          <button v-for="ex in examples" :key="ex" class="chip" @click="useExample(ex)">
            {{ ex }}
          </button>
        </div>
      </div>

      <div v-else class="messages-area">
        <div ref="scroller" class="messages-scroll" @scroll="onScroll">
          <div class="messages-inner">
            <template v-for="(msg, idx) in messageList" :key="msg.id">
              <!-- 尚无可见内容的流式助手消息不单独渲染，由下方 TurnStatus 统一展示等待状态 -->
              <MessageItem
                v-if="!(idx === streamingIndex && !messageHasVisibleContent(msg))"
                :data-message-id="msg.id"
                :message="msg"
                :streaming="idx === streamingIndex"
                @resent="onSent"
              />
            </template>
            <TurnStatus
              v-if="turnStatus"
              :phase="turnStatus.phase"
              :tool-name="turnStatus.toolName"
              :tool-count="turnStatus.toolCount"
              :started-at="turnStatus.startedAt"
              :show-avatar="turnStatus.showAvatar"
              :retry="activeSession?.retry"
            />
            <QuestionPanel
              v-if="activeQuestion"
              :key="activeQuestion.requestId"
              :request="activeQuestion"
            />
          </div>
        </div>
        <MessageRail :scroller="scroller" :messages="messageList" @jump="onJump" />
        <ChatSearch
          v-if="searchOpen"
          :messages="messageList"
          @select="onSearchSelect"
          @close="closeSearch"
        />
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
  background: var(--bg-content);
}

/* Windows 使用 titleBarOverlay，右上角留出窗口控制按钮位置 */
:global(html.platform-win32) .chat-header {
  padding-right: 150px;
}

.header-title {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  font-size: 13px;
}

.header-workspace {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 3px 6px;
  margin-left: -6px;
  border-radius: 6px;
  -webkit-app-region: no-drag;
  transition: background 0.12s;
}

.header-workspace:hover {
  background: var(--bg-hover);
}

.header-folder {
  color: var(--folder);
  flex-shrink: 0;
}

.header-ws {
  flex-shrink: 0;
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

.header-icon-btn {
  width: 28px;
  height: 28px;
  border-radius: 7px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  transition: background 0.12s, color 0.12s;
}

.header-icon-btn:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.header-icon-btn.active {
  background: var(--accent-soft);
  color: var(--accent);
}

.sc-toggle {
  position: relative;
}

.sc-badge-count {
  position: absolute;
  top: -3px;
  right: -5px;
  min-width: 15px;
  height: 15px;
  padding: 0 4px;
  border-radius: 999px;
  background: var(--accent);
  color: var(--on-accent);
  font-size: 9.5px;
  font-weight: 700;
  line-height: 15px;
  text-align: center;
  font-variant-numeric: tabular-nums;
  box-shadow: 0 0 0 2px var(--bg-content);
  pointer-events: none;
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
  background: var(--warning-soft);
  border: 1px solid var(--warning-border);
  color: var(--warning-text);
}

.banner.error {
  background: var(--danger-soft);
  border: 1px solid var(--danger-border);
  color: var(--danger-text);
}

.banner-text {
  flex: 1;
  min-width: 0;
  word-break: break-word;
  white-space: pre-wrap;
}

.banner-text code {
  font-family: var(--font-mono);
  background: var(--code-inline-bg);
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
  background: var(--bg-hover);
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
  background: var(--code-inline-bg);
  padding: 1px 5px;
  border-radius: 4px;
  word-break: break-all;
  color: inherit;
  transition: background 0.12s, color 0.12s;
}

.welcome-path:hover {
  background: var(--bg-hover);
  color: var(--text);
  text-decoration: underline;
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
  background: var(--bg-subtle);
  color: var(--text-secondary);
  font-size: 12.5px;
  transition: background 0.12s, color 0.12s, border-color 0.12s;
}

.chip:hover {
  background: var(--bg-hover);
  color: var(--text);
  border-color: var(--border-hover);
}

.messages-area {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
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

.messages-scroll :deep(.search-flash) {
  border-radius: 12px;
  animation: search-flash 1.2s ease-out;
}

@keyframes search-flash {
  0% {
    background-color: var(--accent-soft);
  }
  60% {
    background-color: var(--accent-soft);
  }
  100% {
    background-color: transparent;
  }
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
