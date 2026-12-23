<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { Sparkles } from 'lucide-vue-next'

const props = withDefaults(
  defineProps<{
    phase: 'waiting' | 'tool' | 'processing' | 'writing'
    startedAt?: number
    toolName?: string
    toolCount?: number
    showAvatar?: boolean
    retry?: { attempt: number; maxRetries: number } | null
  }>(),
  { showAvatar: true }
)

const now = ref(Date.now())
let timer: ReturnType<typeof setInterval> | null = null

onMounted(() => {
  timer = setInterval(() => {
    now.value = Date.now()
  }, 500)
})

onBeforeUnmount(() => {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
})

const elapsedSeconds = computed<number>(() => {
  if (!props.startedAt) return 0
  return Math.max(0, Math.floor((now.value - props.startedAt) / 1000))
})

function formatElapsed(total: number): string {
  if (total < 60) return `${total}s`
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`
}

const elapsedText = computed<string>(() => {
  if (!props.startedAt) return ''
  return formatElapsed(elapsedSeconds.value)
})

/** 长时间等待时逐步切换的提示文案，让用户知道程序仍在工作 */
const WAITING_LABELS: Array<{ after: number; text: string }> = [
  { after: 0, text: '正在思考' },
  { after: 4, text: '正在分析你的问题' },
  { after: 10, text: '正在规划解决步骤' },
  { after: 20, text: '仍在认真处理，请稍候' }
]

function toolAction(name: string): string {
  switch (name) {
    case 'Bash':
      return '执行命令'
    case 'Read':
      return '读取文件'
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return '修改文件'
    case 'Glob':
    case 'Grep':
      return '搜索代码'
    case 'WebFetch':
    case 'WebSearch':
      return '查询资料'
    case 'Task':
    case 'Agent':
      return '处理子任务'
    case 'TodoWrite':
      return '更新任务清单'
    case 'AskUserQuestion':
      return '整理问题'
    default:
      return name ? `调用 ${name}` : '执行工具'
  }
}

const label = computed<string>(() => {
  if (props.phase === 'tool') {
    const name = props.toolName ?? ''
    const count = props.toolCount ?? 1
    const isSubagent = name === 'Task' || name === 'Agent'
    if (count > 1) {
      return isSubagent ? `正在处理 ${count} 个子任务` : `正在执行 ${count} 个工具`
    }
    if (isSubagent) return '正在处理子任务'
    return `正在${toolAction(name)}`
  }
  if (props.phase === 'processing') return '正在整理结果'
  if (props.phase === 'writing') return '正在生成回复'
  if (props.retry) {
    const attempt = Math.max(1, props.retry.attempt)
    if (props.retry.maxRetries > 0) {
      return `网络异常，正在重试（${attempt}/${props.retry.maxRetries}）`
    }
    return `网络异常，正在重试（第 ${attempt} 次）`
  }
  let text = WAITING_LABELS[0].text
  for (const item of WAITING_LABELS) {
    if (elapsedSeconds.value >= item.after) text = item.text
  }
  return text
})
</script>

<template>
  <div class="turn-status" :class="{ 'no-avatar': !showAvatar }" role="status" aria-live="polite">
    <div v-if="showAvatar" class="turn-avatar" aria-hidden="true">
      <Sparkles :size="14" />
    </div>
    <div class="turn-pill">
      <span class="turn-dots" aria-hidden="true">
        <span class="turn-dot"></span>
        <span class="turn-dot"></span>
        <span class="turn-dot"></span>
      </span>
      <span class="turn-label">{{ label }}</span>
      <span v-if="elapsedText" class="turn-elapsed" aria-hidden="true">{{ elapsedText }}</span>
    </div>
  </div>
</template>

<style scoped>
.turn-status {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  margin: 0 0 18px;
  width: 100%;
}

/* 前面已有助手消息时，省略头像，与助手正文左对齐（26px 头像 + 12px 间距） */
.turn-status.no-avatar {
  padding-left: 38px;
}

.turn-avatar {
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

.turn-pill {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 28px;
  max-width: 100%;
  padding: 4px 12px;
  border-radius: 12px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  box-shadow: 0 1px 3px rgba(50, 38, 26, 0.07);
  overflow: hidden;
  font-size: 13px;
  line-height: 1.5;
  user-select: none;
}

/* 柔和的高光扫过，表示仍在持续工作 */
.turn-pill::after {
  content: '';
  position: absolute;
  inset: 0;
  background: linear-gradient(100deg, transparent 15%, var(--accent-soft) 50%, transparent 85%);
  transform: translateX(-100%);
  animation: turn-sweep 2.6s ease-in-out infinite;
  pointer-events: none;
}

.turn-pill > * {
  position: relative;
  z-index: 1;
}

.turn-dots {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex-shrink: 0;
}

.turn-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--accent);
  animation: turn-dot 1.2s ease-in-out infinite;
}

.turn-dot:nth-child(2) {
  animation-delay: 0.15s;
}

.turn-dot:nth-child(3) {
  animation-delay: 0.3s;
}

.turn-label {
  font-weight: 500;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.turn-elapsed {
  flex-shrink: 0;
  margin-left: 2px;
  padding-left: 8px;
  border-left: 1px solid var(--border);
  font-size: 11px;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}

@keyframes turn-dot {
  0%,
  60%,
  100% {
    opacity: 0.3;
    transform: translateY(0);
  }
  30% {
    opacity: 1;
    transform: translateY(-3px);
  }
}

@keyframes turn-sweep {
  0% {
    transform: translateX(-100%);
    opacity: 1;
  }
  60% {
    transform: translateX(100%);
    opacity: 0;
  }
  100% {
    transform: translateX(100%);
    opacity: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .turn-pill::after {
    animation: none;
    opacity: 0;
  }
  .turn-dot {
    animation: none;
    opacity: 0.65;
  }
}
</style>
