<script setup lang="ts">
import { computed, ref } from 'vue'
import {
  Check,
  ChevronDown,
  ChevronRight,
  FileText,
  Globe,
  Loader2,
  Search,
  ShieldAlert,
  Sparkles,
  Terminal,
  X
} from 'lucide-vue-next'
import type { ToolUseBlock } from '@shared/types'

const props = defineProps<{ block: ToolUseBlock }>()

const expanded = ref(false)

const icon = computed(() => {
  const name = props.block.name
  if (name === 'Bash') return Terminal
  if (['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(name)) return FileText
  if (['Glob', 'Grep'].includes(name)) return Search
  if (['WebFetch', 'WebSearch'].includes(name)) return Globe
  return Sparkles
})

const summaryText = computed<string>(() => {
  const input = props.block.input ?? {}
  const str = (value: unknown): string => (typeof value === 'string' ? value : '')
  const name = props.block.name
  if (name === 'Bash') return str(input.command) || str(input.description)
  if (['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(name)) {
    return str(input.file_path) || str(input.notebook_path)
  }
  if (name === 'Glob' || name === 'Grep') return str(input.pattern)
  if (name === 'WebFetch') return str(input.url)
  if (name === 'WebSearch') return str(input.query)
  if (name === 'Task' || name === 'Agent') return str(input.description) || str(input.prompt)
  if (name === 'TodoWrite') {
    const todos = Array.isArray(input.todos) ? input.todos.length : 0
    return `${todos} 项待办`
  }
  if (name === 'AskUserQuestion') return str(input.question)
  const firstString = Object.values(input).find((v): v is string => typeof v === 'string')
  return firstString ?? ''
})

const statusText = computed<string>(() => {
  switch (props.block.status) {
    case 'running':
      return '执行中'
    case 'done':
      return '完成'
    case 'error':
      return '失败'
    case 'denied':
      return '已拒绝'
  }
})

const inputPretty = computed<string>(() => {
  const input = props.block.input ?? {}
  if (Object.keys(input).length === 0) return ''
  try {
    const text = JSON.stringify(input, null, 2)
    return text.length > 8000 ? `${text.slice(0, 8000)}\n…（内容过长已截断）` : text
  } catch {
    return ''
  }
})
</script>

<template>
  <div class="tool-card" :class="block.status">
    <button class="tool-header" @click="expanded = !expanded">
      <ChevronDown v-if="expanded" :size="13" class="chevron" />
      <ChevronRight v-else :size="13" class="chevron" />
      <component :is="icon" :size="14" class="tool-icon" />
      <span class="tool-name">{{ block.name }}</span>
      <span class="tool-summary" :title="summaryText">{{ summaryText }}</span>
      <span class="tool-status" :title="statusText">
        <Loader2 v-if="block.status === 'running'" :size="13" class="spin" />
        <Check v-else-if="block.status === 'done'" :size="13" />
        <X v-else-if="block.status === 'error'" :size="13" />
        <ShieldAlert v-else :size="13" />
      </span>
    </button>

    <div v-if="expanded" class="tool-body">
      <template v-if="inputPretty">
        <div class="tool-label">参数</div>
        <pre class="tool-pre">{{ inputPretty }}</pre>
      </template>
      <div class="tool-label">结果</div>
      <div v-if="block.status === 'running'" class="tool-running">
        <Loader2 :size="13" class="spin" />
        <span>正在执行…</span>
      </div>
      <pre v-else-if="block.result" class="tool-pre result" :class="{ error: block.status === 'error' }">{{
        block.result
      }}</pre>
      <div v-else class="tool-empty">无输出</div>
    </div>
  </div>
</template>

<style scoped>
.tool-card {
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--bg-subtle);
  margin: 6px 0;
  overflow: hidden;
}

.tool-card.running {
  border-color: var(--accent-border);
}

.tool-header {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 8px 10px;
  text-align: left;
  min-width: 0;
}

.tool-header:hover {
  background: var(--bg-hover);
}

.chevron {
  color: var(--text-muted);
  flex-shrink: 0;
}

.tool-icon {
  color: var(--text-secondary);
  flex-shrink: 0;
}

.tool-name {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
  flex-shrink: 0;
}

.tool-summary {
  flex: 1;
  min-width: 0;
  font-family: var(--font-mono);
  font-size: 11.5px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tool-status {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  color: var(--success);
}

.tool-card.running .tool-status {
  color: var(--accent);
}

.tool-card.error .tool-status {
  color: var(--danger);
}

.tool-card.denied .tool-status {
  color: var(--warning);
}

.spin {
  animation: spin 1s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

.tool-body {
  border-top: 1px solid var(--border);
  padding: 10px 12px 12px;
}

.tool-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-muted);
  margin: 8px 0 5px;
  letter-spacing: 0.04em;
}

.tool-label:first-child {
  margin-top: 0;
}

.tool-pre {
  margin: 0;
  padding: 9px 11px;
  background: var(--pre-bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.55;
  color: var(--text-secondary);
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 300px;
  overflow: auto;
}

.tool-pre.result.error {
  border-color: var(--danger-border);
  color: var(--danger-text);
}

.tool-running {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-muted);
  padding: 4px 0;
}

.tool-empty {
  font-size: 12px;
  color: var(--text-muted);
  padding: 2px 0;
}
</style>
