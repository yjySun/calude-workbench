<script lang="ts">
/** 按终端保存命令历史，关闭/重新打开面板后仍然保留 */
const terminalHistory = new Map<string, string[]>()
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { Eraser, Loader2, Play, Plus, Square, SquareTerminal, X } from 'lucide-vue-next'
import type { TerminalScript } from '@shared/types'
import type { TerminalTabView } from '../store'
import {
  activeWorkspace,
  clearTerminal,
  closeTerminal,
  createTerminal,
  ensureTerminal,
  runTerminalCommand,
  sendTerminalInput,
  setTerminalHeight,
  setTerminalOpen,
  showToast,
  state,
  stopTerminal
} from '../store'
import AnsiText from './AnsiText.vue'

const workspace = activeWorkspace
const workspaceId = computed(() => workspace.value?.id ?? '')

const tabs = computed<TerminalTabView[]>(() => {
  const ids = state.workspaceTerminals[workspaceId.value] ?? []
  return ids
    .map((id) => state.terminals[id])
    .filter((tab): tab is TerminalTabView => Boolean(tab))
})

const activeTerminalId = computed<string | null>(
  () => state.activeTerminalByWorkspace[workspaceId.value] ?? null
)

const activeTab = computed<TerminalTabView | null>(() => {
  const id = activeTerminalId.value
  return id ? state.terminals[id] ?? null : null
})

const scripts = computed<TerminalScript[]>(() => state.terminalScripts[workspaceId.value] ?? [])

function shortenPath(full: string): string {
  const ws = workspace.value
  if (ws) {
    if (full === ws.path) return ws.name || full
    const prefix = full.startsWith(`${ws.path}/`) || full.startsWith(`${ws.path}\\`)
    if (prefix) {
      const rel = full.slice(ws.path.length + 1)
      if (rel.length <= 40) return `${ws.name}/${rel}`
    }
  }
  const parts = full.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? full
}

const promptLabel = computed(() => {
  const tab = activeTab.value
  return tab ? shortenPath(tab.cwd) : ''
})

function tabTitle(tab: TerminalTabView, index: number): string {
  if (tab.command) {
    const command = tab.command.replace(/\s+/g, ' ').trim()
    return command.length > 22 ? `${command.slice(0, 22)}…` : command
  }
  return tabs.value.length > 1 ? `终端 ${index + 1}` : '终端'
}

// ---- 输出滚动 ----
const bodyRef = ref<HTMLDivElement | null>(null)
let stickToBottom = true

function scrollToBottom(): void {
  const el = bodyRef.value
  if (el) el.scrollTop = el.scrollHeight
}

function onBodyScroll(): void {
  const el = bodyRef.value
  if (!el) return
  stickToBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48
}

const activityKey = computed(() => {
  const tab = activeTab.value
  if (!tab) return '0'
  const last = tab.chunks[tab.chunks.length - 1]
  return `${tab.id}:${tab.chunks.length}:${last?.text.length ?? 0}`
})

watch(activityKey, () => {
  if (stickToBottom) void nextTick(scrollToBottom)
})

// ---- 输入、命令历史与执行 ----
const inputRef = ref<HTMLInputElement | null>(null)
const inputText = ref('')
const historyIndex = ref(-1)
let draftBeforeHistory = ''

function focusInput(): void {
  void nextTick(() => inputRef.value?.focus())
}

function onBodyClick(): void {
  const selection = window.getSelection()
  if (selection && selection.toString().length > 0) return
  focusInput()
}

watch(
  activeTerminalId,
  () => {
    stickToBottom = true
    historyIndex.value = -1
    inputText.value = ''
    void nextTick(() => {
      scrollToBottom()
      focusInput()
    })
  },
  { immediate: true }
)

watch(
  workspaceId,
  (id) => {
    if (!id) return
    stickToBottom = true
    historyIndex.value = -1
    inputText.value = ''
    void ensureTerminal(id)
  },
  { immediate: true }
)

function pushHistory(tabId: string, command: string): void {
  const list = terminalHistory.get(tabId) ?? []
  if (list[list.length - 1] !== command) list.push(command)
  if (list.length > 200) list.splice(0, list.length - 200)
  terminalHistory.set(tabId, list)
}

function navigateHistory(direction: -1 | 1): void {
  const tab = activeTab.value
  if (!tab) return
  const list = terminalHistory.get(tab.id) ?? []
  if (list.length === 0) return
  const current = historyIndex.value
  let next: number
  if (direction < 0) {
    if (current === -1) {
      draftBeforeHistory = inputText.value
      next = list.length - 1
    } else {
      next = Math.max(0, current - 1)
    }
  } else {
    if (current === -1) return
    next = current + 1
    if (next >= list.length) next = -1
  }
  historyIndex.value = next
  inputText.value = next === -1 ? draftBeforeHistory : list[next] ?? ''
  void nextTick(() => {
    const el = inputRef.value
    if (el) el.setSelectionRange(el.value.length, el.value.length)
  })
}

async function submit(): Promise<void> {
  const tab = activeTab.value
  if (!tab) return
  const text = inputText.value
  if (tab.running) {
    if (!text.trim()) return
    inputText.value = ''
    historyIndex.value = -1
    const ok = await sendTerminalInput(tab.id, `${text}\n`)
    if (!ok) inputText.value = text
    focusInput()
    return
  }
  const command = text.trim()
  if (!command) return
  pushHistory(tab.id, command)
  historyIndex.value = -1
  draftBeforeHistory = ''
  inputText.value = ''
  const ok = await runTerminalCommand(tab.id, command)
  if (!ok) inputText.value = text
  focusInput()
}

function onInputKeydown(e: KeyboardEvent): void {
  const tab = activeTab.value
  if (!tab) return
  if (e.key === 'Enter' && !e.isComposing) {
    e.preventDefault()
    void submit()
    return
  }
  if (e.key === 'ArrowUp' && !e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
    e.preventDefault()
    navigateHistory(-1)
    return
  }
  if (e.key === 'ArrowDown' && !e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
    e.preventDefault()
    navigateHistory(1)
    return
  }
  if (e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === 'c') {
    const el = inputRef.value
    if (el && el.selectionStart !== el.selectionEnd) return
    e.preventDefault()
    if (tab.running) {
      inputText.value = ''
      historyIndex.value = -1
      void stopTerminal(tab.id)
    } else if (inputText.value) {
      inputText.value = ''
      historyIndex.value = -1
    }
    return
  }
  if (e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === 'l') {
    e.preventDefault()
    void clearTerminal(tab.id)
  }
}

// ---- 标签页与工具栏操作 ----
function selectTab(id: string): void {
  const ws = workspaceId.value
  if (!ws) return
  state.activeTerminalByWorkspace[ws] = id
  focusInput()
}

async function newTab(): Promise<void> {
  const ws = workspaceId.value
  if (!ws) return
  const id = await createTerminal(ws)
  if (id) focusInput()
}

async function closeTab(id: string): Promise<void> {
  await closeTerminal(id)
}

async function stopActive(): Promise<void> {
  const tab = activeTab.value
  if (tab?.running) await stopTerminal(tab.id)
}

async function clearActive(): Promise<void> {
  const tab = activeTab.value
  if (tab) await clearTerminal(tab.id)
}

async function runScript(script: TerminalScript): Promise<void> {
  const tab = activeTab.value
  if (!tab) return
  if (tab.running) {
    showToast('当前终端正在执行命令，请先停止或新建终端')
    return
  }
  pushHistory(tab.id, script.command)
  historyIndex.value = -1
  inputText.value = ''
  await runTerminalCommand(tab.id, script.command)
  focusInput()
}

function closePanel(): void {
  setTerminalOpen(false)
}

// ---- 面板高度拖拽 ----
let resizing = false
let resizeStartY = 0
let resizeStartHeight = 0

function onResizeMove(e: PointerEvent): void {
  if (!resizing) return
  const delta = resizeStartY - e.clientY
  const maxHeight = Math.max(200, Math.round(window.innerHeight * 0.72))
  setTerminalHeight(Math.max(140, Math.min(maxHeight, resizeStartHeight + delta)))
}

function onResizeEnd(): void {
  if (!resizing) return
  resizing = false
  window.removeEventListener('pointermove', onResizeMove)
  window.removeEventListener('pointerup', onResizeEnd)
  document.body.style.cursor = ''
  document.body.style.userSelect = ''
}

function startResize(e: PointerEvent): void {
  e.preventDefault()
  resizing = true
  resizeStartY = e.clientY
  resizeStartHeight = state.terminalHeight
  window.addEventListener('pointermove', onResizeMove)
  window.addEventListener('pointerup', onResizeEnd)
  document.body.style.cursor = 'row-resize'
  document.body.style.userSelect = 'none'
}

onBeforeUnmount(() => {
  onResizeEnd()
})

const placeholder = computed(() =>
  activeTab.value?.running
    ? '输入内容将发送到进程（Enter 发送，Ctrl+C 停止）'
    : '输入命令后回车执行，例如 pnpm dev'
)
</script>

<template>
  <section class="terminal-panel" :style="{ height: `${state.terminalHeight}px` }">
    <div class="terminal-resize" title="拖动调整高度" @pointerdown="startResize" />

    <header class="terminal-header">
      <div class="terminal-tabs">
        <button
          v-for="(tab, index) in tabs"
          :key="tab.id"
          class="terminal-tab"
          :class="{ active: tab.id === activeTerminalId }"
          :title="tab.command || tab.cwd"
          @click="selectTab(tab.id)"
        >
          <SquareTerminal :size="13" class="terminal-tab-icon" />
          <span class="terminal-tab-title">{{ tabTitle(tab, index) }}</span>
          <Loader2 v-if="tab.running" :size="11" class="terminal-tab-spin" />
          <span
            class="terminal-tab-close"
            title="关闭终端"
            @click.stop="closeTab(tab.id)"
          >
            <X :size="12" />
          </span>
        </button>
        <button class="terminal-icon-btn" title="新建终端" @click="newTab">
          <Plus :size="14" />
        </button>
      </div>

      <div class="terminal-actions">
        <button
          v-if="activeTab?.running"
          class="terminal-icon-btn stop"
          title="停止进程（Ctrl+C）"
          @click="stopActive"
        >
          <Square :size="12" />
        </button>
        <button
          v-if="activeTab"
          class="terminal-icon-btn"
          title="清空输出（Ctrl+L）"
          @click="clearActive"
        >
          <Eraser :size="14" />
        </button>
        <button class="terminal-icon-btn" title="关闭终端面板" @click="closePanel">
          <X :size="15" />
        </button>
      </div>
    </header>

    <div ref="bodyRef" class="terminal-body" @scroll="onBodyScroll" @click="onBodyClick">
      <div v-if="!activeTab" class="terminal-empty">
        <SquareTerminal :size="26" />
        <p>还没有终端，点击下方按钮新建一个。</p>
        <button class="terminal-empty-btn" @click="newTab">
          <Plus :size="14" />
          新建终端
        </button>
      </div>

      <div v-else-if="activeTab.chunks.length === 0" class="terminal-empty">
        <SquareTerminal :size="26" />
        <p>
          将在 <code>{{ workspace?.path }}</code> 中执行命令，输出会实时显示在这里。
        </p>
        <div v-if="scripts.length > 0" class="terminal-scripts">
          <button
            v-for="script in scripts"
            :key="script.name"
            class="terminal-script-chip"
            :title="script.command"
            @click="runScript(script)"
          >
            <Play :size="11" />
            {{ script.name }}
          </button>
        </div>
      </div>

      <div v-else class="terminal-output">
        <template v-for="chunk in activeTab.chunks" :key="chunk.id">
          <div v-if="chunk.kind === 'command'" class="term-command">
            <span class="term-command-mark">{{ promptLabel }} ❯</span>
            <span>{{ chunk.text }}</span>
          </div>
          <div v-else-if="chunk.kind === 'system'" class="term-system">
            {{ chunk.text }}
          </div>
          <div v-else-if="chunk.kind === 'stdin'" class="term-stdin">
            {{ chunk.text }}
          </div>
          <span v-else class="term-chunk">
            <AnsiText :text="chunk.text" />
          </span>
        </template>
      </div>
    </div>

    <div v-if="activeTab" class="terminal-input-bar">
      <span class="terminal-input-prompt" :title="activeTab.cwd">{{ promptLabel }}</span>
      <input
        ref="inputRef"
        v-model="inputText"
        class="terminal-input"
        type="text"
        spellcheck="false"
        autocomplete="off"
        autocapitalize="off"
        :placeholder="placeholder"
        @keydown="onInputKeydown"
      />
      <div class="terminal-input-actions">
        <button
          v-if="activeTab.running"
          class="terminal-icon-btn stop"
          title="停止进程（Ctrl+C）"
          @click="stopActive"
        >
          <Square :size="12" />
        </button>
        <button
          v-else
          class="terminal-icon-btn"
          title="执行命令（Enter）"
          @click="submit"
        >
          <Play :size="14" />
        </button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.terminal-panel {
  position: relative;
  flex-shrink: 0;
  min-height: 140px;
  display: flex;
  flex-direction: column;
  border-top: 1px solid var(--border-strong);
  background: var(--term-bg);
}

.terminal-resize {
  position: absolute;
  top: -3px;
  left: 0;
  right: 0;
  height: 6px;
  cursor: row-resize;
  z-index: 5;
}

.terminal-resize:hover {
  background: var(--accent-soft);
}

.terminal-header {
  height: 38px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 0 8px;
  background: var(--bg-content);
  border-bottom: 1px solid var(--border);
}

.terminal-tabs {
  display: flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: none;
}

.terminal-tabs::-webkit-scrollbar {
  display: none;
}

.terminal-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 6px 0 9px;
  border-radius: 7px;
  border: 1px solid transparent;
  font-size: 12px;
  color: var(--text-muted);
  max-width: 210px;
  flex-shrink: 0;
  transition: background 0.12s, color 0.12s;
}

.terminal-tab:hover {
  background: var(--bg-hover);
  color: var(--text-secondary);
}

.terminal-tab.active {
  background: var(--term-bg);
  border-color: var(--border);
  color: var(--text);
}

.terminal-tab-icon {
  flex-shrink: 0;
}

.terminal-tab-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.terminal-tab-spin {
  flex-shrink: 0;
  color: var(--accent);
  animation: terminal-spin 1s linear infinite;
}

.terminal-tab-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 17px;
  height: 17px;
  border-radius: 5px;
  flex-shrink: 0;
  opacity: 0;
  transition: opacity 0.12s, background 0.12s;
}

.terminal-tab:hover .terminal-tab-close,
.terminal-tab.active .terminal-tab-close {
  opacity: 0.65;
}

.terminal-tab-close:hover {
  opacity: 1;
  background: var(--bg-hover);
}

.terminal-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.terminal-icon-btn {
  width: 26px;
  height: 26px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  transition: background 0.12s, color 0.12s;
}

.terminal-icon-btn:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.terminal-icon-btn.stop {
  color: var(--danger);
}

.terminal-icon-btn.stop:hover {
  background: var(--danger-soft);
}

.terminal-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 10px 14px 8px;
}

.terminal-output {
  font-family: var(--font-mono);
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--term-fg);
  white-space: pre-wrap;
  word-break: break-word;
}

.term-chunk {
  white-space: pre-wrap;
}

.term-command {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin-top: 9px;
  color: var(--accent-strong);
  font-family: var(--font-mono);
  font-weight: 600;
}

.term-command:first-child {
  margin-top: 0;
}

.term-command-mark {
  flex-shrink: 0;
  color: var(--accent);
  font-weight: 500;
  user-select: none;
}

.term-system {
  margin: 3px 0;
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: 11.5px;
  user-select: none;
}

.term-stdin {
  margin-top: 4px;
  color: var(--text-secondary);
}

.term-stdin::before {
  content: '› ';
  color: var(--text-muted);
}

.terminal-empty {
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 16px;
  color: var(--text-muted);
  font-size: 12.5px;
  text-align: center;
}

.terminal-empty p {
  margin: 0;
  line-height: 1.6;
}

.terminal-empty code {
  font-family: var(--font-mono);
  font-size: 11.5px;
  background: var(--code-inline-bg);
  padding: 1px 5px;
  border-radius: 4px;
  color: var(--text-secondary);
}

.terminal-empty-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: 8px;
  border: 1px solid var(--border-strong);
  background: var(--bg-subtle);
  color: var(--text-secondary);
  font-size: 12.5px;
  transition: background 0.12s, color 0.12s;
}

.terminal-empty-btn:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.terminal-scripts {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 6px;
  max-width: 560px;
}

.terminal-script-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border-radius: 999px;
  border: 1px solid var(--border-strong);
  background: var(--bg-subtle);
  color: var(--text-secondary);
  font-family: var(--font-mono);
  font-size: 12px;
  transition: background 0.12s, color 0.12s, border-color 0.12s;
}

.terminal-script-chip:hover {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: var(--accent-strong);
}

.terminal-input-bar {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px 10px 14px;
  border-top: 1px solid var(--term-border);
  background: var(--term-bg);
  font-family: var(--font-mono);
  font-size: 12.5px;
}

.terminal-input-prompt {
  flex-shrink: 0;
  max-width: 42%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--accent);
  user-select: none;
}

.terminal-input-prompt::after {
  content: ' ❯';
  color: var(--text-muted);
}

.terminal-input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  color: var(--term-fg);
  font-family: inherit;
  font-size: inherit;
  padding: 3px 0;
}

.terminal-input::placeholder {
  color: var(--text-faint);
}

.terminal-input-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

@keyframes terminal-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
