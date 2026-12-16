<script lang="ts">
/** 按终端保存命令历史，关闭/重新打开面板后仍然保留 */
const terminalHistory = new Map<string, string[]>()
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Eraser, Loader2, Maximize2, Minimize2, Play, Plus, Square, SquareTerminal, X } from 'lucide-vue-next'
import { Terminal, type ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import type { TerminalChunk, TerminalScript } from '@shared/types'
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
  setTerminalMaximized,
  setTerminalOpen,
  showToast,
  state,
  stopTerminal,
  toggleTerminalMaximized
} from '../store'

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

const placeholder = computed(() =>
  activeTab.value?.running
    ? '可直接在终端中交互，或在此输入发送到进程（Enter 发送，Ctrl+C 停止）'
    : '输入命令后回车执行，例如 pnpm dev'
)

// ---- 输入、命令历史与底部输入栏 ----
const panelRef = ref<HTMLElement | null>(null)
const inputRef = ref<HTMLInputElement | null>(null)
const inputText = ref('')
const historyIndex = ref(-1)
let draftBeforeHistory = ''

// ---- Tab 补全 ----
interface CompletionSession {
  start: number
  end: number
  candidates: string[]
  index: number
}
const completion = ref<CompletionSession | null>(null)
let completionSeq = 0

function resetCompletion(): void {
  completionSeq++
  completion.value = null
}

function longestCommonPrefix(list: string[]): string {
  if (list.length === 0) return ''
  let prefix = list[0]
  for (let i = 1; i < list.length && prefix; i++) {
    const other = list[i]
    let j = 0
    while (j < prefix.length && j < other.length && prefix[j] === other[j]) j++
    prefix = prefix.slice(0, j)
  }
  return prefix
}

/** 唯一匹配时补上收尾引号（若有）和空格；目录以 / 结尾则不补 */
function finalizeCandidate(candidate: string): string {
  if (candidate.endsWith('/')) return candidate
  const quote = candidate.startsWith('"') ? '"' : candidate.startsWith("'") ? "'" : ''
  if (quote && !candidate.endsWith(quote)) return `${candidate}${quote} `
  return `${candidate} `
}

function applyCompletionText(text: string): void {
  const session = completion.value
  if (!session) return
  const value = inputText.value
  inputText.value = value.slice(0, session.start) + text + value.slice(session.end)
  const caret = session.start + text.length
  void nextTick(() => {
    const el = inputRef.value
    if (el) {
      el.focus()
      el.setSelectionRange(caret, caret)
    }
  })
}

async function handleTabCompletion(backward: boolean): Promise<void> {
  const tab = activeTab.value
  if (!tab) return
  const session = completion.value
  if (session && session.candidates.length > 0) {
    const step = backward ? -1 : 1
    session.index = (session.index + step + session.candidates.length) % session.candidates.length
    applyCompletionText(session.candidates[session.index])
    return
  }
  const el = inputRef.value
  const cursor = el?.selectionStart ?? inputText.value.length
  const seq = ++completionSeq
  let res
  try {
    res = await window.api.completeTerminalInput(tab.id, inputText.value, cursor)
  } catch {
    return
  }
  if (seq !== completionSeq) return
  if (!res || res.candidates.length === 0) return
  if (res.candidates.length === 1) {
    completion.value = { start: res.start, end: res.end, candidates: res.candidates, index: 0 }
    applyCompletionText(finalizeCandidate(res.candidates[0]))
    completion.value = null
    return
  }
  const current = inputText.value.slice(res.start, res.end)
  const common = longestCommonPrefix(res.candidates)
  completion.value = { start: res.start, end: res.end, candidates: res.candidates, index: -1 }
  if (common.length > current.length) {
    applyCompletionText(common)
  } else {
    completion.value.index = 0
    applyCompletionText(res.candidates[0])
  }
}

function focusInput(): void {
  void nextTick(() => inputRef.value?.focus())
}

function panelHasFocus(): boolean {
  const el = document.activeElement
  return Boolean(el && panelRef.value?.contains(el))
}

function activeTabHasFocus(): boolean {
  const el = document.activeElement
  const id = activeTerminalId.value
  const inst = id ? instances.get(id) : null
  return Boolean(el && inst && inst.host.contains(el))
}

function focusActiveTerminal(): void {
  const id = activeTerminalId.value
  if (!id) return
  instances.get(id)?.term.focus()
}

function focusAfterRun(tabId: string): void {
  const tab = state.terminals[tabId]
  if (tab?.running) {
    void nextTick(() => instances.get(tabId)?.term.focus())
  } else {
    focusInput()
  }
}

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
  completion.value = null
  void nextTick(() => {
    const el = inputRef.value
    if (el) el.setSelectionRange(el.value.length, el.value.length)
  })
}

async function submit(): Promise<void> {
  const tab = activeTab.value
  if (!tab) return
  const text = inputText.value
  completion.value = null
  if (tab.running) {
    if (!text.trim()) return
    inputText.value = ''
    historyIndex.value = -1
    const ok = await sendTerminalInput(tab.id, `${text}\n`)
    if (!ok) inputText.value = text
    focusAfterRun(tab.id)
    return
  }
  const command = text.trim()
  if (!command) return
  pushHistory(tab.id, command)
  historyIndex.value = -1
  draftBeforeHistory = ''
  inputText.value = ''
  const ok = await runTerminalCommand(tab.id, command)
  if (!ok) {
    inputText.value = text
    focusInput()
    return
  }
  focusAfterRun(tab.id)
}

function onInputKeydown(e: KeyboardEvent): void {
  const tab = activeTab.value
  if (!tab) return
  if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault()
    void handleTabCompletion(e.shiftKey)
    return
  }
  if (e.key === 'Escape' && completion.value) {
    e.preventDefault()
    resetCompletion()
    return
  }
  if (e.key !== 'Shift' && e.key !== 'Control' && e.key !== 'Meta' && e.key !== 'Alt') {
    completion.value = null
  }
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
  if (state.activeTerminalByWorkspace[ws] === id) {
    const tab = state.terminals[id]
    if (tab?.running) focusActiveTerminal()
    else focusInput()
    return
  }
  state.activeTerminalByWorkspace[ws] = id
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
  const ok = await runTerminalCommand(tab.id, script.command)
  if (ok) focusAfterRun(tab.id)
}

function closePanel(): void {
  setTerminalOpen(false)
}

function onBodyClick(): void {
  const tab = activeTab.value
  if (!tab) return
  // 命令运行时让 xterm 自己处理点击、选区与键盘交互
  if (tab.running) return
  const id = activeTerminalId.value
  const inst = id ? instances.get(id) : null
  if (inst?.term.hasSelection()) return
  const selection = window.getSelection()?.toString() ?? ''
  if (selection.length > 0) return
  focusInput()
}

// ---- xterm.js 实例管理 ----
interface XtermInstance {
  term: Terminal
  fit: FitAddon
  host: HTMLElement
  lastChunkId: number
  resizeObserver?: ResizeObserver
  resizeTimer?: ReturnType<typeof setTimeout>
  fitRaf?: number
  disposers: Array<() => void>
}

const hostEls = new Map<string, HTMLElement>()
const hostRefSetters = new Map<string, (el: unknown) => void>()
const instances = new Map<string, XtermInstance>()

const showEmptyOverlay = computed(() => {
  const tab = activeTab.value
  return !tab || tab.chunks.length === 0
})

function cssVar(name: string, fallback: string): string {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  return value || fallback
}

function buildXtermTheme(): ITheme {
  return {
    background: cssVar('--term-bg', '#161514'),
    foreground: cssVar('--term-fg', '#e6e2da'),
    cursor: cssVar('--accent', '#d97757'),
    cursorAccent: cssVar('--term-bg', '#161514'),
    selectionBackground: cssVar('--accent-border', 'rgba(217, 119, 87, 0.35)'),
    selectionInactiveBackground: cssVar('--accent-soft', 'rgba(217, 119, 87, 0.14)'),
    black: cssVar('--ansi-black', '#3b3936'),
    red: cssVar('--ansi-red', '#e06c5f'),
    green: cssVar('--ansi-green', '#7dc78f'),
    yellow: cssVar('--ansi-yellow', '#d9b45a'),
    blue: cssVar('--ansi-blue', '#6fa8e8'),
    magenta: cssVar('--ansi-magenta', '#c58ae0'),
    cyan: cssVar('--ansi-cyan', '#5fc8c8'),
    white: cssVar('--ansi-white', '#c9c4bb'),
    brightBlack: cssVar('--ansi-bright-black', '#7a756d'),
    brightRed: cssVar('--ansi-bright-red', '#f08578'),
    brightGreen: cssVar('--ansi-bright-green', '#96d8a5'),
    brightYellow: cssVar('--ansi-bright-yellow', '#e8c874'),
    brightBlue: cssVar('--ansi-bright-blue', '#8bbcf2'),
    brightMagenta: cssVar('--ansi-bright-magenta', '#d6a4ec'),
    brightCyan: cssVar('--ansi-bright-cyan', '#7fdada'),
    brightWhite: cssVar('--ansi-bright-white', '#f2eee6')
  }
}

function accentEscape(): string {
  const raw = cssVar('--accent', '#d97757').trim()
  const hex = /^#([0-9a-fA-F]{6})$/.exec(raw)
  if (hex) {
    const value = parseInt(hex[1], 16)
    return `\x1b[38;2;${(value >> 16) & 255};${(value >> 8) & 255};${value & 255}m`
  }
  return '\x1b[1m'
}

function writeChunk(inst: XtermInstance, chunk: TerminalChunk, first: boolean): void {
  if (chunk.kind === 'command') {
    inst.term.write(`${first ? '' : '\r\n'}${accentEscape()}❯ ${chunk.text}\x1b[0m\r\n`)
  } else if (chunk.kind === 'system') {
    inst.term.write(`${first ? '' : '\r\n'}\x1b[2m${chunk.text}\x1b[0m\r\n`)
  } else if (chunk.kind === 'stdin') {
    inst.term.write(`\x1b[2m› ${chunk.text}\x1b[0m\r\n`)
  } else {
    inst.term.write(chunk.text)
  }
}

function syncChunks(id: string): void {
  const inst = instances.get(id)
  const tab = state.terminals[id]
  if (!inst || !tab) return
  if (tab.chunks.length === 0) {
    if (inst.lastChunkId !== 0) {
      inst.term.reset()
      inst.lastChunkId = 0
    }
    return
  }
  const hadOutput = inst.lastChunkId !== 0
  const buffer = inst.term.buffer.active
  const stickToBottom = !hadOutput || buffer.viewportY >= buffer.baseY
  let wrote = false
  for (const chunk of tab.chunks) {
    if (chunk.id <= inst.lastChunkId) continue
    writeChunk(inst, chunk, inst.lastChunkId === 0)
    inst.lastChunkId = chunk.id
    wrote = true
  }
  if (wrote && stickToBottom) {
    inst.term.write('', () => {
      try {
        inst.term.scrollToBottom()
      } catch {
        // 实例可能已销毁
      }
    })
  }
}

function onTerminalData(id: string, data: string): void {
  const tab = state.terminals[id]
  if (!tab?.running) return
  void window.api.sendTerminalInput(id, data).catch(() => {})
}

function onXtermKey(inst: XtermInstance, event: KeyboardEvent): boolean {
  if (event.type !== 'keydown') return true
  const isMac = window.api?.platform === 'darwin'
  const lower = event.key.toLowerCase()
  const isCopy =
    (isMac && event.metaKey && !event.ctrlKey && !event.altKey) ||
    (!isMac && event.ctrlKey && !event.altKey)
  if (isCopy && lower === 'c') {
    if (inst.term.hasSelection()) {
      const selection = inst.term.getSelection()
      if (selection) void window.api.copyText(selection).catch(() => {})
      event.preventDefault()
      return false
    }
    // macOS 上 Cmd+C 无选区不向进程发送控制字符；Windows 上 Ctrl+C 无选区作为 SIGINT
    if (isMac) return false
  }
  return true
}

function fitVisibleInstance(id: string): void {
  const inst = instances.get(id)
  if (!inst) return
  if (inst.host.clientWidth === 0 || inst.host.clientHeight === 0) return
  try {
    inst.fit.fit()
  } catch {
    // 容器尺寸尚未稳定时忽略
  }
}

function ensureInstance(id: string): void {
  if (instances.has(id)) return
  const host = hostEls.get(id)
  if (!host) return

  const term = new Terminal({
    fontFamily: cssVar('--font-mono', 'Menlo, Monaco, monospace'),
    fontSize: 12.5,
    lineHeight: 1.35,
    cursorBlink: true,
    scrollback: 10000,
    theme: buildXtermTheme()
  })
  const fit = new FitAddon()
  term.loadAddon(fit)
  term.open(host)

  const inst: XtermInstance = { term, fit, host, lastChunkId: 0, disposers: [] }
  instances.set(id, inst)

  const dataDisposable = term.onData((data) => onTerminalData(id, data))
  const resizeDisposable = term.onResize(({ cols, rows }) => {
    if (inst.resizeTimer) clearTimeout(inst.resizeTimer)
    inst.resizeTimer = setTimeout(() => {
      inst.resizeTimer = undefined
      void window.api.resizeTerminal(id, cols, rows).catch(() => {})
    }, 60)
  })
  inst.disposers.push(
    () => dataDisposable.dispose(),
    () => resizeDisposable.dispose()
  )
  term.attachCustomKeyEventHandler((event) => onXtermKey(inst, event))

  const observer = new ResizeObserver(() => {
    if (inst.fitRaf) cancelAnimationFrame(inst.fitRaf)
    inst.fitRaf = requestAnimationFrame(() => {
      inst.fitRaf = undefined
      fitVisibleInstance(id)
    })
  })
  observer.observe(host)
  inst.resizeObserver = observer

  fitVisibleInstance(id)
  syncChunks(id)

  if (activeTerminalId.value === id && state.terminals[id]?.running) {
    void nextTick(() => term.focus())
  }
}

function disposeInstance(id: string): void {
  const inst = instances.get(id)
  if (!inst) return
  instances.delete(id)
  inst.resizeObserver?.disconnect()
  if (inst.fitRaf) cancelAnimationFrame(inst.fitRaf)
  if (inst.resizeTimer) clearTimeout(inst.resizeTimer)
  for (const dispose of inst.disposers) {
    try {
      dispose()
    } catch {
      // 忽略
    }
  }
  try {
    inst.term.dispose()
  } catch {
    // 忽略
  }
}

function disposeAllInstances(): void {
  for (const id of [...instances.keys()]) disposeInstance(id)
}

function syncInstances(): void {
  const ids = tabs.value.map((tab) => tab.id)
  const alive = new Set(ids)
  for (const id of [...instances.keys()]) {
    if (!alive.has(id)) disposeInstance(id)
  }
  for (const id of ids) ensureInstance(id)
}

function registerHost(id: string, el: unknown): void {
  if (el instanceof HTMLElement) {
    hostEls.set(id, el)
    if (!instances.has(id)) void nextTick(() => ensureInstance(id))
  } else {
    hostEls.delete(id)
  }
}

function hostRefSetter(id: string): (el: unknown) => void {
  let setter = hostRefSetters.get(id)
  if (!setter) {
    setter = (el: unknown) => registerHost(id, el)
    hostRefSetters.set(id, setter)
  }
  return setter
}

// ---- 面板高度拖拽 ----
let resizing = false
let resizeFromMaximized = false
let resizeStarted = false
let resizeStartY = 0
let resizeStartHeight = 0

function onResizeMove(e: PointerEvent): void {
  if (!resizing) return
  if (!resizeStarted) {
    resizeStarted = true
    if (resizeFromMaximized) {
      // 从最大化状态实际拖动时再解除最大化，按当前全屏高度继续缩放
      setTerminalMaximized(false)
      resizeFromMaximized = false
    }
  }
  const delta = resizeStartY - e.clientY
  const maxHeight = Math.max(200, Math.round(window.innerHeight - 110))
  setTerminalHeight(Math.max(140, Math.min(maxHeight, resizeStartHeight + delta)))
}

function onResizeEnd(): void {
  if (!resizing) return
  resizing = false
  resizeStarted = false
  resizeFromMaximized = false
  window.removeEventListener('pointermove', onResizeMove)
  window.removeEventListener('pointerup', onResizeEnd)
  document.body.style.cursor = ''
  document.body.style.userSelect = ''
}

function startResize(e: PointerEvent): void {
  e.preventDefault()
  resizeFromMaximized = state.terminalMaximized
  resizeStarted = false
  resizeStartHeight = resizeFromMaximized
    ? Math.max(200, window.innerHeight - 52)
    : state.terminalHeight
  resizing = true
  resizeStartY = e.clientY
  window.addEventListener('pointermove', onResizeMove)
  window.addEventListener('pointerup', onResizeEnd)
  document.body.style.cursor = 'row-resize'
  document.body.style.userSelect = 'none'
}

function onResizeDblClick(): void {
  toggleTerminalMaximized()
}

// ---- 响应式联动 ----
watch(
  () => tabs.value.map((tab) => tab.id),
  () => {
    syncInstances()
  },
  { flush: 'post' }
)

watch(
  () =>
    Object.values(state.terminals)
      .map((tab) => `${tab.id}:${tab.chunks.length}:${tab.chunks[tab.chunks.length - 1]?.id ?? 0}`)
      .join('|'),
  () => {
    for (const id of instances.keys()) syncChunks(id)
  },
  { flush: 'post' }
)

watch(
  activeTerminalId,
  (id) => {
    historyIndex.value = -1
    inputText.value = ''
    resetCompletion()
    if (!id) return
    void nextTick(() => {
      fitVisibleInstance(id)
      const tab = state.terminals[id]
      if (tab?.running) focusActiveTerminal()
      else focusInput()
    })
  },
  { immediate: true }
)

watch(
  () => activeTab.value?.running ?? false,
  (running, wasRunning) => {
    const id = activeTerminalId.value
    if (!id) return
    if (running && !wasRunning) {
      void nextTick(() => {
        if (activeTerminalId.value !== id) return
        fitVisibleInstance(id)
        instances.get(id)?.term.focus()
      })
    } else if (!running && wasRunning) {
      void nextTick(() => {
        if (activeTabHasFocus() || panelHasFocus()) focusInput()
      })
    }
  }
)

watch(
  workspaceId,
  (id) => {
    if (!id) return
    historyIndex.value = -1
    inputText.value = ''
    resetCompletion()
    void ensureTerminal(id)
  },
  { immediate: true }
)

watch(
  () => state.resolvedTheme,
  () => {
    void nextTick(() => {
      const theme = buildXtermTheme()
      for (const inst of instances.values()) inst.term.options.theme = theme
    })
  }
)

onMounted(() => {
  syncInstances()
})

onBeforeUnmount(() => {
  onResizeEnd()
  disposeAllInstances()
  hostEls.clear()
  hostRefSetters.clear()
})
</script>

<template>
  <section
    ref="panelRef"
    class="terminal-panel"
    :class="{ maximized: state.terminalMaximized }"
    :style="state.terminalMaximized ? undefined : { height: `${state.terminalHeight}px` }"
  >
    <div
      class="terminal-resize"
      title="拖动调整高度，双击最大化/还原"
      @pointerdown="startResize"
      @dblclick="onResizeDblClick"
    />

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
        <button
          class="terminal-icon-btn"
          :title="state.terminalMaximized ? '还原终端高度' : '最大化终端'"
          @click="toggleTerminalMaximized"
        >
          <Minimize2 v-if="state.terminalMaximized" :size="14" />
          <Maximize2 v-else :size="14" />
        </button>
        <button class="terminal-icon-btn" title="收起终端面板" @click="closePanel">
          <X :size="15" />
        </button>
      </div>
    </header>

    <div class="terminal-body" @click="onBodyClick">
      <div class="terminal-stage">
        <div
          v-for="tab in tabs"
          v-show="tab.id === activeTerminalId"
          :key="tab.id"
          class="terminal-host-wrap"
        >
          <div :ref="hostRefSetter(tab.id)" class="terminal-host"></div>
        </div>
      </div>

      <div v-if="!activeTab" class="terminal-empty">
        <SquareTerminal :size="26" />
        <p>还没有终端，点击下方按钮新建一个。</p>
        <button class="terminal-empty-btn" @click="newTab">
          <Plus :size="14" />
          新建终端
        </button>
      </div>

      <div v-else-if="showEmptyOverlay" class="terminal-empty">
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

/* 最大化：覆盖聊天区（保留顶部会话栏），高度自适应主面板 */
.terminal-panel.maximized {
  position: absolute;
  inset: 52px 0 0 0;
  height: auto;
  min-height: 0;
  z-index: 30;
  border-top-color: var(--border);
  box-shadow: 0 -10px 30px rgba(0, 0, 0, 0.12);
}

.terminal-resize {
  position: absolute;
  top: -4px;
  left: 0;
  right: 0;
  height: 8px;
  cursor: row-resize;
  z-index: 5;
  display: flex;
  align-items: center;
  justify-content: center;
}

.terminal-resize::after {
  content: '';
  width: 40px;
  height: 4px;
  border-radius: 999px;
  background: var(--border-strong);
  opacity: 0;
  transition: opacity 0.12s, background 0.12s;
}

.terminal-resize:hover::after,
.terminal-resize:active::after {
  opacity: 1;
  background: var(--accent);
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
  position: relative;
  flex: 1;
  min-height: 0;
  overflow: hidden;
  background: var(--term-bg);
}

.terminal-stage {
  position: absolute;
  inset: 0;
}

.terminal-host-wrap {
  position: absolute;
  inset: 0;
  padding: 6px 6px 4px 12px;
}

.terminal-host {
  width: 100%;
  height: 100%;
}

.terminal-empty {
  position: absolute;
  inset: 0;
  z-index: 2;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 16px;
  background: var(--term-bg);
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
