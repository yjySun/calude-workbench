<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { ChevronDown, ChevronUp, List, Search, X } from 'lucide-vue-next'
import type { ChatMessage, ToolUseBlock } from '@shared/types'
import { buildSnippet, matchText, type SnippetSegment } from '../fuzzy'

const props = defineProps<{
  messages: ChatMessage[]
}>()

const emit = defineEmits<{
  (e: 'select', payload: { messageId: string; query: string }): void
  (e: 'close'): void
}>()

interface SearchResult {
  messageId: string
  role: ChatMessage['role']
  segments: SnippetSegment[]
}

const query = ref('')
const activeIndex = ref(-1)
/** 结果面板是否收起（仅保留搜索栏与计数、上下条导航） */
const collapsed = ref(false)
const inputEl = ref<HTMLInputElement | null>(null)
const listEl = ref<HTMLDivElement | null>(null)

const textCache = new WeakMap<ChatMessage, string>()

/** 把一条消息里所有可搜索文字拼起来（正文、思考过程、工具调用与结果、问卷回答） */
function searchTextOf(msg: ChatMessage): string {
  const cached = textCache.get(msg)
  if (cached !== undefined) return cached
  const parts: string[] = []
  for (const block of msg.blocks) {
    if (block.type === 'text') {
      parts.push(block.text)
    } else if (block.type === 'thinking') {
      parts.push(block.thinking)
    } else {
      const tool = block as ToolUseBlock
      parts.push(tool.name)
      try {
        parts.push(JSON.stringify(tool.input))
      } catch {
        // 忽略无法序列化的输入
      }
      if (tool.result) parts.push(tool.result)
      if (tool.answers) parts.push(Object.values(tool.answers).join('\n'))
    }
  }
  if (msg.images && msg.images.length > 0) {
    for (const img of msg.images) {
      if (img.name) parts.push(img.name)
    }
  }
  if (msg.files && msg.files.length > 0) {
    for (const file of msg.files) {
      if (file.name) parts.push(file.name)
    }
  }
  const text = parts.join('\n').trim()
  textCache.set(msg, text)
  return text
}

const results = computed<SearchResult[]>(() => {
  const q = query.value.trim()
  if (!q) return []
  const out: SearchResult[] = []
  for (const msg of props.messages) {
    const text = searchTextOf(msg)
    if (!text) continue
    const match = matchText(text, q)
    if (!match) continue
    const snippet = buildSnippet(text, match.ranges)
    out.push({ messageId: msg.id, role: msg.role, segments: snippet.segments })
  }
  return out
})

watch(query, () => {
  activeIndex.value = -1
})

watch(results, () => {
  if (activeIndex.value >= results.value.length) activeIndex.value = -1
})

function selectIndex(index: number): void {
  const list = results.value
  if (list.length === 0) return
  const normalized = ((index % list.length) + list.length) % list.length
  activeIndex.value = normalized
  emit('select', { messageId: list[normalized].messageId, query: query.value.trim() })
  void nextTick(() => {
    const el = listEl.value?.querySelector<HTMLElement>('.search-result.active')
    el?.scrollIntoView({ block: 'nearest' })
  })
}

function step(delta: number): void {
  const list = results.value
  if (list.length === 0) return
  if (activeIndex.value < 0) selectIndex(delta > 0 ? 0 : list.length - 1)
  else selectIndex(activeIndex.value + delta)
}

function onInputKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    e.preventDefault()
    emit('close')
  } else if (e.key === 'Enter') {
    e.preventDefault()
    step(e.shiftKey ? -1 : 1)
  } else if (e.key === 'ArrowDown') {
    e.preventDefault()
    step(1)
  } else if (e.key === 'ArrowUp') {
    e.preventDefault()
    step(-1)
  }
}

onMounted(() => {
  void nextTick(() => {
    inputEl.value?.focus()
    inputEl.value?.select()
  })
})
</script>

<template>
  <div class="chat-search">
    <div class="search-bar">
      <Search :size="14" class="search-icon" />
      <input
        ref="inputEl"
        v-model="query"
        class="search-input"
        type="text"
        placeholder="搜索对话内容…"
        spellcheck="false"
        @keydown="onInputKeydown"
      />
      <span v-if="query.trim()" class="search-count">
        {{ activeIndex >= 0 ? `${activeIndex + 1} / ${results.length}` : `${results.length} 条` }}
      </span>
      <button
        type="button"
        class="search-btn"
        :class="{ on: !collapsed && results.length > 0 }"
        :title="collapsed ? '展开匹配列表' : '收起匹配列表'"
        :disabled="results.length === 0"
        @click="collapsed = !collapsed"
      >
        <List :size="14" />
      </button>
      <button
        type="button"
        class="search-btn"
        title="上一个 (Shift+Enter / ↑)"
        :disabled="results.length === 0"
        @click="step(-1)"
      >
        <ChevronUp :size="14" />
      </button>
      <button
        type="button"
        class="search-btn"
        title="下一个 (Enter / ↓)"
        :disabled="results.length === 0"
        @click="step(1)"
      >
        <ChevronDown :size="14" />
      </button>
      <button type="button" class="search-btn" title="关闭 (Esc)" @click="emit('close')">
        <X :size="14" />
      </button>
    </div>

    <div v-if="query.trim() && !collapsed" ref="listEl" class="search-results">
      <div v-if="results.length === 0" class="search-empty">没有找到匹配内容</div>
      <button
        v-for="(item, idx) in results"
        :key="item.messageId"
        type="button"
        class="search-result"
        :class="{ active: idx === activeIndex }"
        @click="selectIndex(idx)"
      >
        <span class="result-role" :class="item.role">
          {{ item.role === 'user' ? '你' : 'Claude' }}
        </span>
        <span class="result-text">
          <template v-for="(seg, si) in item.segments" :key="si">
            <mark v-if="seg.hit">{{ seg.text }}</mark>
            <template v-else>{{ seg.text }}</template>
          </template>
        </span>
      </button>
    </div>
  </div>
</template>

<style scoped>
.chat-search {
  position: absolute;
  top: 12px;
  right: 44px;
  width: 340px;
  max-width: calc(100% - 64px);
  z-index: 6;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.search-bar {
  display: flex;
  align-items: center;
  gap: 4px;
  height: 34px;
  padding: 0 6px 0 10px;
  border-radius: 9px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  box-shadow: var(--shadow-pop);
}

.search-icon {
  color: var(--text-muted);
  flex-shrink: 0;
}

.search-input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  color: var(--text);
  font-size: 13px;
  padding: 0 2px;
}

.search-input::placeholder {
  color: var(--text-muted);
}

.search-count {
  font-size: 11.5px;
  color: var(--text-muted);
  white-space: nowrap;
  padding: 0 2px;
  flex-shrink: 0;
}

.search-btn {
  width: 24px;
  height: 24px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  flex-shrink: 0;
  transition: background 0.12s, color 0.12s;
}

.search-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text);
}

.search-btn.on {
  background: var(--accent-soft);
  color: var(--accent-strong);
}

.search-btn:disabled {
  opacity: 0.4;
}

.search-results {
  max-height: 300px;
  overflow-y: auto;
  padding: 4px;
  border-radius: 10px;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  box-shadow: var(--shadow-pop);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.search-empty {
  padding: 12px 8px;
  font-size: 12.5px;
  color: var(--text-muted);
  text-align: center;
}

.search-result {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  width: 100%;
  text-align: left;
  padding: 6px 8px;
  border-radius: 7px;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--text-secondary);
  transition: background 0.12s;
}

.search-result:hover {
  background: var(--bg-hover);
}

.search-result.active {
  background: var(--accent-soft);
  color: var(--text);
}

.result-role {
  flex-shrink: 0;
  font-size: 11px;
  padding: 1px 5px;
  border-radius: 999px;
  background: var(--bg-subtle);
  color: var(--text-muted);
  margin-top: 1px;
}

.result-role.user {
  background: var(--accent-soft);
  color: var(--accent-strong);
}

.result-text {
  min-width: 0;
  word-break: break-word;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.result-text mark {
  background: var(--accent-soft);
  color: var(--accent-strong);
  font-weight: 600;
  padding: 0 1px;
  border-radius: 3px;
}
</style>
