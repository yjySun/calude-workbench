<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ArrowUp, Folder, Square } from 'lucide-vue-next'
import type { SlashCommandInfo } from '@shared/types'
import {
  activeRunning,
  activeWorkspace,
  loadSkills,
  sendMessage,
  state,
  stopSession
} from '../store'

const emit = defineEmits<{ (e: 'sent'): void }>()

const textareaRef = ref<HTMLTextAreaElement | null>(null)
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

/** 输入框整段内容为 `/xxx`（不含空白）时触发技能菜单 */
const slashQuery = computed<string | null>(() => {
  const value = text.value
  if (!value.startsWith('/')) return null
  const rest = value.slice(1)
  if (/\s/.test(rest)) return null
  return rest
})

const dismissedQuery = ref<string | null>(null)
const activeIndex = ref(0)

const showMenu = computed(
  () => slashQuery.value !== null && dismissedQuery.value !== slashQuery.value
)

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

function resize(): void {
  const el = textareaRef.value
  if (!el) return
  el.style.height = 'auto'
  el.style.height = `${Math.min(el.scrollHeight, 220)}px`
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
    }
    resize()
  })
}

function moveActive(delta: number): void {
  const len = filteredSkills.value.length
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

  if (showMenu.value) {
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
      dismissedQuery.value = slashQuery.value
      return
    }
    if (event.key === 'Tab' && !event.shiftKey) {
      event.preventDefault()
      const current = filteredSkills.value[activeIndex.value]
      if (current) chooseSkill(current)
      return
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      const current = filteredSkills.value[activeIndex.value]
      if (current) chooseSkill(current)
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

watch(filteredSkills, (list) => {
  if (activeIndex.value >= list.length) activeIndex.value = 0
})

watch(activeIndex, async (idx) => {
  await nextTick()
  const el = menuListRef.value?.children[idx] as HTMLElement | undefined
  el?.scrollIntoView({ block: 'nearest' })
})

watch(showMenu, (open) => {
  if (open && workspaceId.value) void loadSkills(workspaceId.value, true)
})

watch(
  workspaceId,
  (id) => {
    if (id) void loadSkills(id)
  },
  { immediate: true }
)

watch(text, () => {
  void nextTick(resize)
})

watch(sessionId, () => {
  void nextTick(() => {
    resize()
    textareaRef.value?.focus()
  })
})

// 点击菜单和输入框之外的地方时关闭提示框
function onDocumentMouseDown(event: MouseEvent): void {
  if (!showMenu.value) return
  const target = event.target as Node | null
  if (!target) return
  if (menuRef.value?.contains(target)) return
  if (textareaRef.value?.contains(target)) return
  dismissedQuery.value = slashQuery.value
}

onMounted(() => {
  document.addEventListener('mousedown', onDocumentMouseDown, true)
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
      <div v-if="showMenu" ref="menuRef" class="slash-menu" role="listbox" aria-label="技能与命令">
        <div class="slash-menu-head">
          <span>技能与命令</span>
          <span v-if="loadingSkills" class="slash-loading">加载中…</span>
        </div>
        <div v-if="filteredSkills.length > 0" ref="menuListRef" class="slash-list">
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
        <div v-else class="slash-empty">
          {{ loadingSkills ? '正在加载技能…' : '没有匹配的技能' }}
        </div>
        <div class="slash-menu-foot">↑↓ 选择 · Tab / Enter 确认 · Esc 关闭</div>
      </div>
    </Transition>
    <div class="composer" :class="{ focused: false }">
      <textarea
        ref="textareaRef"
        v-model="text"
        class="composer-input"
        rows="1"
        placeholder="输入消息，让 Claude 在工作区中执行任务…（输入 / 选择技能）"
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
      <span class="hint">Enter 发送 · Shift+Enter 换行 · / 调用技能</span>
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
  align-items: flex-end;
  gap: 8px;
  padding: 10px 10px 10px 16px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  border-radius: 16px;
  box-shadow: var(--shadow-composer);
  transition: border-color 0.15s ease;
}

.composer:focus-within {
  border-color: var(--accent-ring);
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
