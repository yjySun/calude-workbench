<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ArrowUp, ChevronDown, Folder, Square } from 'lucide-vue-next'
import type { PermissionMode, SlashCommandInfo } from '@shared/types'
import {
  activeRunning,
  activeSession,
  activeWorkspace,
  loadModels,
  loadSkills,
  loadWorkspaceFiles,
  sendMessage,
  setModel,
  setPermissionMode,
  state,
  stopSession
} from '../store'

const emit = defineEmits<{ (e: 'sent'): void }>()

const permissionModes: Array<{ value: PermissionMode; label: string; description: string }> = [
  { value: 'default', label: '手动', description: '修改文件或执行大部分命令前都会询问' },
  { value: 'acceptEdits', label: '自动接受编辑', description: '自动接受文件编辑与删除，执行命令前仍会询问' },
  { value: 'plan', label: '计划模式', description: '只探索并给出方案，不修改文件' },
  { value: 'bypassPermissions', label: '完全放行', description: '所有操作都不再询问，谨慎使用' }
]

const modeMenuOpen = ref(false)
const modeMenuRef = ref<HTMLElement | null>(null)
const modelMenuOpen = ref(false)
const modelMenuRef = ref<HTMLElement | null>(null)

const selectedModel = computed(() => activeSession.value?.model || 'default')

const currentModel = computed(
  () =>
    state.models.find((m) => m.value === selectedModel.value) ?? {
      value: selectedModel.value,
      displayName: activeSession.value?.model || '默认模型',
      description: ''
    }
)

function toggleModelMenu(): void {
  modelMenuOpen.value = !modelMenuOpen.value
  if (modelMenuOpen.value) void loadModels()
}

function selectModel(value: string): void {
  modelMenuOpen.value = false
  const next = value === 'default' ? '' : value
  if ((activeSession.value?.model ?? '') !== next) void setModel(next)
}

const currentMode = computed(
  () =>
    permissionModes.find((m) => m.value === activeSession.value?.permissionMode) ??
    permissionModes[permissionModes.length - 1]
)

function selectMode(mode: PermissionMode): void {
  modeMenuOpen.value = false
  if (activeSession.value?.permissionMode !== mode) void setPermissionMode(mode)
}

const textareaRef = ref<HTMLTextAreaElement | null>(null)
const mirrorRef = ref<HTMLElement | null>(null)
const menuRef = ref<HTMLElement | null>(null)
const menuListRef = ref<HTMLElement | null>(null)

const sessionId = computed(() => state.activeSessionId ?? '')
const workspaceId = computed(() => activeWorkspace.value?.id ?? '')

const text = computed<string>({
  get: () => (sessionId.value ? state.drafts[sessionId.value] ?? '' : ''),
  set: (value: string) => {
    if (sessionId.value) state.drafts[sessionId.value] = value
  }
})

const canSend = computed(() => text.value.trim().length > 0 && !activeRunning.value)

const caret = ref(0)

function syncCaret(): void {
  const el = textareaRef.value
  if (!el) return
  caret.value = el.selectionStart ?? 0
}

/** 镜像层使用的文本（输入法组词期间也能实时显示） */
const mirrorText = ref('')

function syncScroll(): void {
  const el = textareaRef.value
  const mirror = mirrorRef.value
  if (el && mirror) mirror.scrollTop = el.scrollTop
}

function onInput(event: Event): void {
  const el = event.target as HTMLTextAreaElement
  mirrorText.value = el.value
  syncCaret()
  void nextTick(resize)
}

interface TextSegment {
  text: string
  mention: boolean
}

const fileSet = computed<Set<string>>(
  () => new Set(workspaceId.value ? state.files[workspaceId.value] ?? [] : [])
)

/** 把文本按 @文件路径 拆成片段，用于镜像层高亮已引用的文件 */
const mentionSegments = computed<TextSegment[]>(() => {
  const value = mirrorText.value
  if (!value) return []
  const files = fileSet.value
  if (files.size === 0) return [{ text: value, mention: false }]
  const segments: TextSegment[] = []
  const regex = /(^|\s)(@[^\s]+)/g
  let lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = regex.exec(value)) !== null) {
    const token = match[2]
    if (!files.has(token.slice(1))) continue
    const tokenStart = match.index + match[1].length
    if (tokenStart > lastIndex) {
      segments.push({ text: value.slice(lastIndex, tokenStart), mention: false })
    }
    segments.push({ text: token, mention: true })
    lastIndex = tokenStart + token.length
  }
  if (lastIndex < value.length) {
    segments.push({ text: value.slice(lastIndex), mention: false })
  }
  return segments
})

/** 输入框整段内容为 `/xxx`（不含空白）时触发技能菜单 */
const slashQuery = computed<string | null>(() => {
  const value = text.value
  if (!value.startsWith('/')) return null
  const rest = value.slice(1)
  if (/\s/.test(rest)) return null
  return rest
})

interface FileTrigger {
  /** `@` 在文本中的起始位置 */
  start: number
  /** 触发词结束位置（当前光标） */
  end: number
  /** `@` 之后已输入的内容 */
  query: string
}

/** 光标处正在输入的 `@xxx` 触发词 */
const fileTrigger = computed<FileTrigger | null>(() => {
  const value = text.value
  const pos = Math.min(Math.max(caret.value, 0), value.length)
  const before = value.slice(0, pos)
  const match = /(?:^|\s)@([^\s@]*)$/.exec(before)
  if (!match) return null
  const start = pos - match[1].length - 1
  return { start, end: pos, query: match[1] }
})

const fileQuery = computed<string | null>(() => fileTrigger.value?.query ?? null)

const dismissedQuery = ref<string | null>(null)
const dismissedFileQuery = ref<string | null>(null)
const activeIndex = ref(0)

const showSlash = computed(
  () => slashQuery.value !== null && dismissedQuery.value !== slashQuery.value
)
const showFiles = computed(
  () =>
    !showSlash.value &&
    fileTrigger.value !== null &&
    dismissedFileQuery.value !== fileTrigger.value.query
)
const menuOpen = computed(() => showSlash.value || showFiles.value)

const allSkills = computed<SlashCommandInfo[]>(() =>
  workspaceId.value ? state.skills[workspaceId.value] ?? [] : []
)
const loadingSkills = computed(
  () => workspaceId.value ? Boolean(state.skillsLoading[workspaceId.value]) : false
)

const filteredSkills = computed<SlashCommandInfo[]>(() => {
  const raw = slashQuery.value ?? ''
  const q = raw.trim().toLowerCase()
  const list = allSkills.value
  if (!q) return list
  const scored: Array<{ cmd: SlashCommandInfo; rank: number }> = []
  for (const cmd of list) {
    const name = cmd.name.toLowerCase()
    const aliases = cmd.aliases?.map((a) => a.toLowerCase()) ?? []
    let rank = -1
    if (name === q) rank = 0
    else if (name.startsWith(q)) rank = 1
    else if (aliases.some((a) => a === q)) rank = 2
    else if (aliases.some((a) => a.startsWith(q))) rank = 3
    else if (name.includes(q)) rank = 4
    else if (aliases.some((a) => a.includes(q))) rank = 5
    else if (cmd.description.toLowerCase().includes(q)) rank = 6
    if (rank >= 0) scored.push({ cmd, rank })
  }
  scored.sort(
    (a, b) =>
      a.rank - b.rank ||
      Number(Boolean(a.cmd.builtin)) - Number(Boolean(b.cmd.builtin)) ||
      a.cmd.name.localeCompare(b.cmd.name)
  )
  return scored.map((s) => s.cmd)
})

const FILE_MATCH_LIMIT = 200

const allFiles = computed<string[]>(() =>
  workspaceId.value ? state.files[workspaceId.value] ?? [] : []
)
const loadingFiles = computed(
  () => workspaceId.value ? Boolean(state.filesLoading[workspaceId.value]) : false
)

const filteredFiles = computed<string[]>(() => {
  const q = (fileTrigger.value?.query ?? '').trim().toLowerCase()
  const list = allFiles.value
  if (!q) return list.slice(0, FILE_MATCH_LIMIT)
  const scored: Array<{ path: string; rank: number }> = []
  for (const p of list) {
    const lower = p.toLowerCase()
    const base = lower.slice(lower.lastIndexOf('/') + 1)
    let rank = -1
    if (base === q) rank = 0
    else if (base.startsWith(q)) rank = 1
    else if (lower.startsWith(q)) rank = 2
    else if (base.includes(q)) rank = 3
    else if (lower.includes(q)) rank = 4
    if (rank >= 0) scored.push({ path: p, rank })
  }
  scored.sort(
    (a, b) => a.rank - b.rank || a.path.length - b.path.length || a.path.localeCompare(b.path)
  )
  return scored.slice(0, FILE_MATCH_LIMIT).map((s) => s.path)
})

const menuCount = computed(() => {
  if (showSlash.value) return filteredSkills.value.length
  if (showFiles.value) return filteredFiles.value.length
  return 0
})

function sourceLabel(cmd: SlashCommandInfo): string {
  if (cmd.source) {
    const map: Record<string, string> = {
      user: '用户',
      project: '项目',
      plugin: '插件',
      local: '本地'
    }
    return map[cmd.source.toLowerCase()] ?? cmd.source
  }
  return cmd.builtin ? '内置' : '技能'
}

const MAX_INPUT_HEIGHT = 220

function resize(): void {
  const el = textareaRef.value
  if (!el) return
  el.style.height = 'auto'
  el.style.height = `${Math.min(el.scrollHeight, MAX_INPUT_HEIGHT)}px`
  // 仅在内容超出最大高度时才显示滚动条，避免空输入框出现滚动条
  el.style.overflowY = el.scrollHeight > MAX_INPUT_HEIGHT ? 'auto' : 'hidden'
  syncScroll()
}

function chooseSkill(cmd: SlashCommandInfo): void {
  text.value = `/${cmd.name} `
  dismissedQuery.value = null
  void nextTick(() => {
    const el = textareaRef.value
    if (el) {
      el.focus()
      const pos = el.value.length
      el.setSelectionRange(pos, pos)
      caret.value = pos
    }
    resize()
  })
}

function chooseFile(path: string): void {
  const trigger = fileTrigger.value
  if (!trigger) return
  const insert = `@${path} `
  const value = text.value
  text.value = value.slice(0, trigger.start) + insert + value.slice(trigger.end)
  dismissedFileQuery.value = null
  const nextPos = trigger.start + insert.length
  void nextTick(() => {
    const el = textareaRef.value
    if (el) {
      el.focus()
      el.setSelectionRange(nextPos, nextPos)
    }
    caret.value = nextPos
    resize()
  })
}

function chooseCurrent(): void {
  if (showSlash.value) {
    const current = filteredSkills.value[activeIndex.value]
    if (current) chooseSkill(current)
  } else if (showFiles.value) {
    const current = filteredFiles.value[activeIndex.value]
    if (current) chooseFile(current)
  }
}

function dismissMenu(): void {
  if (showSlash.value) dismissedQuery.value = slashQuery.value
  else if (showFiles.value) dismissedFileQuery.value = fileTrigger.value?.query ?? ''
}

function moveActive(delta: number): void {
  const len = menuCount.value
  if (len === 0) return
  activeIndex.value = (activeIndex.value + delta + len) % len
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
  // 中文输入法组词中不拦截按键
  if (event.isComposing || event.keyCode === 229) return

  if (menuOpen.value) {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      moveActive(1)
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      moveActive(-1)
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      dismissMenu()
      return
    }
    if (event.key === 'Tab' && !event.shiftKey) {
      event.preventDefault()
      chooseCurrent()
      return
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      chooseCurrent()
      return
    }
  }

  if (event.key !== 'Enter') return
  if (event.shiftKey) return
  event.preventDefault()
  void submit()
}

watch(slashQuery, () => {
  activeIndex.value = 0
  if (dismissedQuery.value !== null) dismissedQuery.value = null
})

watch(fileQuery, () => {
  activeIndex.value = 0
  if (dismissedFileQuery.value !== null) dismissedFileQuery.value = null
})

watch([filteredSkills, filteredFiles], () => {
  if (activeIndex.value >= menuCount.value) activeIndex.value = 0
})

watch(activeIndex, async (idx) => {
  await nextTick()
  const el = menuListRef.value?.children[idx] as HTMLElement | undefined
  el?.scrollIntoView({ block: 'nearest' })
})

watch(showSlash, (open) => {
  if (open && workspaceId.value) void loadSkills(workspaceId.value, true)
})

watch(showFiles, (open) => {
  if (open && workspaceId.value) void loadWorkspaceFiles(workspaceId.value, true)
})

watch(
  workspaceId,
  (id) => {
    if (!id) return
    void loadSkills(id)
    void loadWorkspaceFiles(id)
  },
  { immediate: true }
)

watch(
  text,
  (value) => {
    mirrorText.value = value
    void nextTick(resize)
  },
  { immediate: true }
)

watch(sessionId, () => {
  void nextTick(() => {
    resize()
    textareaRef.value?.focus()
  })
})

// 点击菜单和输入框之外的地方时关闭提示框
function onDocumentMouseDown(event: MouseEvent): void {
  const target = event.target as Node | null
  if (!target) return
  if (modeMenuOpen.value && !modeMenuRef.value?.contains(target)) {
    modeMenuOpen.value = false
  }
  if (modelMenuOpen.value && !modelMenuRef.value?.contains(target)) {
    modelMenuOpen.value = false
  }
  if (!menuOpen.value) return
  if (menuRef.value?.contains(target)) return
  if (textareaRef.value?.contains(target)) return
  dismissMenu()
}

onMounted(() => {
  document.addEventListener('mousedown', onDocumentMouseDown, true)
  void loadModels()
  resize()
  textareaRef.value?.focus()
})

onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onDocumentMouseDown, true)
})
</script>

<template>
  <div class="composer-wrap">
    <Transition name="slash-pop">
      <div
        v-if="menuOpen"
        ref="menuRef"
        class="slash-menu"
        role="listbox"
        :aria-label="showSlash ? '技能与命令' : '引用文件'"
      >
        <div class="slash-menu-head">
          <span>{{ showSlash ? '技能与命令' : '引用文件' }}</span>
          <span v-if="showSlash ? loadingSkills : loadingFiles" class="slash-loading">
            加载中…
          </span>
        </div>
        <div v-if="showSlash && filteredSkills.length > 0" ref="menuListRef" class="slash-list">
          <button
            v-for="(cmd, idx) in filteredSkills"
            :key="cmd.name"
            type="button"
            class="slash-item"
            :class="{ active: idx === activeIndex }"
            role="option"
            :aria-selected="idx === activeIndex"
            :title="cmd.description"
            @mousedown.prevent
            @mouseenter="activeIndex = idx"
            @click="chooseSkill(cmd)"
          >
            <span class="slash-item-main">
              <span class="slash-name">/{{ cmd.name }}</span>
              <span v-if="cmd.argumentHint" class="slash-args">{{ cmd.argumentHint }}</span>
              <span class="slash-desc">{{ cmd.description || '暂无描述' }}</span>
              <span class="slash-source">{{ sourceLabel(cmd) }}</span>
            </span>
          </button>
        </div>
        <div
          v-else-if="showFiles && filteredFiles.length > 0"
          ref="menuListRef"
          class="slash-list"
        >
          <button
            v-for="(path, idx) in filteredFiles"
            :key="path"
            type="button"
            class="slash-item"
            :class="{ active: idx === activeIndex }"
            role="option"
            :aria-selected="idx === activeIndex"
            :title="path"
            @mousedown.prevent
            @mouseenter="activeIndex = idx"
            @click="chooseFile(path)"
          >
            <span class="slash-item-main">
              <span class="slash-name file-name">@{{ path }}</span>
            </span>
          </button>
        </div>
        <div v-else class="slash-empty">
          <template v-if="showSlash">
            {{ loadingSkills ? '正在加载技能…' : '没有匹配的技能' }}
          </template>
          <template v-else>
            {{ loadingFiles ? '正在加载文件…' : '没有匹配的文件' }}
          </template>
        </div>
        <div class="slash-menu-foot">↑↓ 选择 · Tab / Enter 确认 · Esc 关闭</div>
      </div>
    </Transition>
    <div class="composer" :class="{ focused: false }">
      <div class="composer-input-wrap">
        <div ref="mirrorRef" class="composer-mirror" aria-hidden="true"><span v-for="(seg, idx) in mentionSegments" :key="idx" class="mirror-seg" :class="{ 'mention-token': seg.mention }">{{ seg.text }}</span><span>&#8203;</span></div>
        <textarea
          ref="textareaRef"
          v-model="text"
          class="composer-input"
          rows="1"
          placeholder="输入消息，让 Claude 在工作区中执行任务…（/ 选择技能，@ 引用文件）"
          spellcheck="false"
          @input="onInput"
          @scroll="syncScroll"
          @click="syncCaret"
          @keyup="syncCaret"
          @select="syncCaret"
          @keydown="onKeydown"
        ></textarea>
      </div>
      <div class="composer-toolbar">
        <div class="toolbar-left">
          <div ref="modelMenuRef" class="mode-wrap" title="切换模型（对后续消息生效）">
            <button
              type="button"
              class="toolbar-select mode-trigger"
              :aria-expanded="modelMenuOpen"
              @click="toggleModelMenu"
            >
              <span class="model-trigger-label">{{ currentModel.displayName }}</span>
              <ChevronDown :size="13" class="mode-chevron" :class="{ open: modelMenuOpen }" />
            </button>
            <Transition name="mode-pop">
              <div
                v-if="modelMenuOpen"
                class="mode-menu model-menu-left"
                role="listbox"
                aria-label="选择模型"
              >
                <button
                  v-for="m in state.models"
                  :key="m.value"
                  type="button"
                  class="mode-item"
                  :class="{ active: m.value === selectedModel }"
                  role="option"
                  :aria-selected="m.value === selectedModel"
                  @click="selectModel(m.value)"
                >
                  <span class="mode-item-label">{{ m.displayName }}</span>
                  <span class="mode-item-desc">{{ m.description }}</span>
                </button>
                <div v-if="state.models.length === 0" class="model-empty">
                  {{ state.modelsLoading ? '正在加载模型…' : '没有可用的模型' }}
                </div>
              </div>
            </Transition>
          </div>
        </div>
        <div class="toolbar-right">
          <div ref="modeMenuRef" class="mode-wrap" title="工具调用权限模式">
            <button
              type="button"
              class="toolbar-select mode-trigger"
              :class="{ danger: currentMode.value === 'bypassPermissions' }"
              :aria-expanded="modeMenuOpen"
              @click="modeMenuOpen = !modeMenuOpen"
            >
              <span>{{ currentMode.label }}</span>
              <ChevronDown :size="13" class="mode-chevron" :class="{ open: modeMenuOpen }" />
            </button>
            <Transition name="mode-pop">
              <div
                v-if="modeMenuOpen"
                class="mode-menu"
                role="listbox"
                aria-label="工具调用权限模式"
              >
                <button
                  v-for="mode in permissionModes"
                  :key="mode.value"
                  type="button"
                  class="mode-item"
                  :class="{
                    active: mode.value === activeSession?.permissionMode,
                    danger: mode.value === 'bypassPermissions'
                  }"
                  role="option"
                  :aria-selected="mode.value === activeSession?.permissionMode"
                  @click="selectMode(mode.value)"
                >
                  <span class="mode-item-label">{{ mode.label }}</span>
                  <span class="mode-item-desc">{{ mode.description }}</span>
                </button>
              </div>
            </Transition>
          </div>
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
      </div>
    </div>
    <div class="composer-footer">
      <span class="hint">Enter 发送 · Shift+Enter 换行 · / 技能 · @ 文件</span>
      <span v-if="activeWorkspace" class="cwd" :title="activeWorkspace.path">
        <Folder :size="12" />
        <span class="cwd-path">{{ activeWorkspace.path }}</span>
      </span>
    </div>
  </div>
</template>

<style scoped>
.composer-wrap {
  position: relative;
  flex-shrink: 0;
  padding: 6px 24px 14px;
}

.slash-menu {
  position: absolute;
  left: 50%;
  bottom: calc(100% - 2px);
  transform: translateX(-50%);
  width: min(880px, calc(100% - 48px));
  z-index: 40;
  display: flex;
  flex-direction: column;
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  border-radius: 14px;
  box-shadow: var(--shadow-pop);
  overflow: hidden;
}

.slash-menu-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 10px 4px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--text-muted);
}

.slash-loading {
  font-weight: 400;
}

.slash-list {
  max-height: 240px;
  overflow-y: auto;
  padding: 2px 5px 5px;
}

.slash-item {
  width: 100%;
  display: block;
  padding: 5px 9px;
  border-radius: 8px;
  text-align: left;
  color: var(--text);
  transition: background 0.1s ease;
}

.slash-item + .slash-item {
  margin-top: 1px;
}

.slash-item.active {
  background: var(--accent-soft);
}

.slash-item-main {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.slash-name {
  font-family: var(--font-mono);
  font-size: 12.5px;
  font-weight: 600;
  color: var(--accent-strong);
  flex-shrink: 0;
}

.slash-name.file-name {
  flex: 1;
  min-width: 0;
  font-weight: 500;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.slash-args {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 160px;
  flex-shrink: 1;
  min-width: 0;
}

.slash-source {
  flex-shrink: 0;
  font-size: 10px;
  line-height: 1;
  padding: 2px 5px;
  border-radius: 999px;
  background: var(--bg-subtle);
  border: 1px solid var(--border);
  color: var(--text-muted);
}

.slash-desc {
  flex: 1;
  min-width: 0;
  font-size: 12px;
  line-height: 1.45;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.slash-empty {
  padding: 12px 10px 14px;
  text-align: center;
  font-size: 12px;
  color: var(--text-muted);
}

.slash-menu-foot {
  padding: 5px 10px;
  border-top: 1px solid var(--border);
  font-size: 10.5px;
  color: var(--text-faint);
  background: var(--bg-subtle);
}

.slash-pop-enter-active,
.slash-pop-leave-active {
  transition: opacity 0.12s ease, transform 0.12s ease;
}

.slash-pop-enter-from,
.slash-pop-leave-to {
  opacity: 0;
  transform: translateX(-50%) translateY(4px);
}

.composer {
  max-width: 880px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 10px 8px 16px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  border-radius: 16px;
  box-shadow: var(--shadow-composer);
  transition: border-color 0.15s ease;
}

.composer:focus-within {
  border-color: var(--accent-ring);
}

.composer-input-wrap {
  position: relative;
  width: 100%;
  min-width: 0;
}

.composer-mirror,
.composer-input {
  width: 100%;
  min-height: 24px;
  max-height: 220px;
  font-family: inherit;
  font-size: 14px;
  line-height: 1.6;
  letter-spacing: normal;
  padding: 3px 6px;
  border: none;
  white-space: pre-wrap;
  overflow-wrap: break-word;
  word-break: break-word;
  box-sizing: border-box;
}

.composer-mirror {
  position: absolute;
  inset: 0;
  overflow: hidden;
  pointer-events: none;
  user-select: none;
  color: var(--text);
}

.mention-token {
  background: var(--accent-soft);
  color: var(--accent-strong);
  border-radius: 5px;
  box-shadow: 0 0 0 1px var(--accent-border);
  padding: 1px 4px;
  margin: -1px -4px;
  -webkit-box-decoration-break: clone;
  box-decoration-break: clone;
}

.composer-input {
  position: relative;
  z-index: 1;
  display: block;
  height: auto;
  overflow-y: hidden;
  background: transparent;
  color: transparent;
  -webkit-text-fill-color: transparent;
  caret-color: var(--text);
  resize: none;
  outline: none;
}

.composer-input::placeholder {
  color: var(--text-muted);
  -webkit-text-fill-color: var(--text-muted);
}

.composer-input::selection {
  background: var(--accent-border);
  color: transparent;
  -webkit-text-fill-color: transparent;
}

.composer-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 32px;
}

.toolbar-left,
.toolbar-right {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.select-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
  min-width: 0;
}

.toolbar-select {
  appearance: none;
  -webkit-appearance: none;
  background: transparent;
  border: none;
  border-radius: 8px;
  color: var(--text-muted);
  font-family: inherit;
  font-size: 12px;
  line-height: 1;
  padding: 6px 24px 6px 8px;
  max-width: 100%;
  cursor: pointer;
  outline: none;
  transition: background 0.12s, color 0.12s;
}

.toolbar-select:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.toolbar-select:focus-visible {
  box-shadow: 0 0 0 1px var(--accent-ring);
  color: var(--text);
}

.toolbar-select option {
  background: var(--bg-elevated);
  color: var(--text);
}

.select-chevron {
  position: absolute;
  right: 7px;
  pointer-events: none;
  color: var(--text-muted);
}

.mode-wrap {
  position: relative;
  display: inline-flex;
  min-width: 0;
}

.mode-trigger {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 6px 8px;
}

.mode-trigger.danger {
  color: var(--danger);
}

.mode-chevron {
  color: var(--text-muted);
  transition: transform 0.12s ease;
}

.mode-chevron.open {
  transform: rotate(180deg);
}

.mode-menu {
  position: absolute;
  right: 0;
  bottom: calc(100% + 8px);
  width: 280px;
  z-index: 40;
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 5px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  border-radius: 12px;
  box-shadow: var(--shadow-pop);
}

.mode-item {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  width: 100%;
  padding: 7px 9px;
  border-radius: 8px;
  text-align: left;
  color: var(--text);
  transition: background 0.1s ease;
}

.mode-item:hover,
.mode-item.active {
  background: var(--accent-soft);
}

.mode-item-label {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
}

.model-menu-left {
  left: 0;
  right: auto;
  width: 320px;
}

.model-trigger-label {
  max-width: 200px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.model-empty {
  padding: 10px 9px;
  font-size: 12px;
  text-align: center;
  color: var(--text-muted);
}

.mode-item.danger .mode-item-label {
  color: var(--danger);
}

.mode-item-desc {
  font-size: 11px;
  line-height: 1.45;
  color: var(--text-muted);
}

.mode-pop-enter-active,
.mode-pop-leave-active {
  transition: opacity 0.12s ease, transform 0.12s ease;
}

.mode-pop-enter-from,
.mode-pop-leave-to {
  opacity: 0;
  transform: translateY(4px);
}

.composer-actions {
  display: flex;
  align-items: center;
  gap: 6px;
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
  color: var(--on-accent);
}

.action-btn.send:hover:not(:disabled) {
  background: var(--accent-hover);
}

.action-btn.send:disabled {
  background: var(--btn-disabled-bg);
  color: var(--text-muted);
}

.action-btn.stop {
  background: var(--danger-soft);
  border: 1px solid var(--danger-border);
  color: var(--danger);
}

.action-btn.stop:hover {
  background: var(--danger-soft-hover);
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
