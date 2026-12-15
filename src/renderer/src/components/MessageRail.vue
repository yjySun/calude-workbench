<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Check, Copy } from 'lucide-vue-next'
import type { ChatMessage, TextBlock } from '@shared/types'
import { showToast } from '../store'

const props = defineProps<{
  scroller: HTMLDivElement | null
  messages: ChatMessage[]
}>()

const emit = defineEmits<{
  (e: 'jump'): void
}>()

interface Tick {
  id: string
  /** 第几个用户提问（从 1 开始） */
  ordinal: number
  /** 在轨道上的纵向位置（px，已扣除轨道滚动偏移） */
  y: number
  text: string
  /** 仅纯文本部分，用于复制（图片占位符不算） */
  copyText: string
  hasText: boolean
}

/** 未扣除轨道滚动偏移的完整坐标 */
interface BaseTick extends Omit<Tick, 'y'> {
  virtualY: number
}

interface Anchor {
  id: string
  top: number
}

/** 轨道上下留白 */
const PAD = 8
/** 相邻横线最小间距（也是悬停热区高度） */
const MIN_GAP = 10

const railEl = ref<HTMLDivElement | null>(null)
const railHeight = ref(0)
const ticks = ref<Tick[]>([])
const activeId = ref<string | null>(null)
const hoveredId = ref<string | null>(null)
const copiedId = ref<string | null>(null)
/** 提问过多、横线放不下时，轨道需要纵向滚动 */
const scrollable = ref(false)

let anchors: Anchor[] = []
let baseTicks: BaseTick[] = []
let contentHeight = 0
const railOffset = ref(0)
let appliedOffset = -1
let observedScroller: HTMLDivElement | null = null
let resizeObserver: ResizeObserver | null = null
let rafId = 0
let hoverTimer: ReturnType<typeof setTimeout> | null = null
let copiedTimer: ReturnType<typeof setTimeout> | null = null

const showRail = computed(() => ticks.value.length >= 2)

const hoveredTick = computed(() => {
  if (!hoveredId.value) return null
  return ticks.value.find((t) => t.id === hoveredId.value) ?? null
})

/** 让预览卡片在轨道顶部 / 底部附近也能完整显示 */
const previewTop = computed(() => {
  const tick = hoveredTick.value
  if (!tick) return 0
  const half = 52
  const height = railHeight.value
  const min = half + 6
  const max = Math.max(min, height - half - 6)
  return Math.min(Math.max(tick.y, min), max)
})

function messageText(msg: ChatMessage): string {
  const text = msg.blocks
    .filter((b): b is TextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
    .trim()
  if (text) return text
  if (msg.images && msg.images.length > 0) return `[图片 ×${msg.images.length}]`
  return '（空消息）'
}

function recompute(): void {
  const sc = props.scroller
  const rail = railEl.value
  const userMsgs = props.messages.filter((m) => m.role === 'user')
  if (!sc || !rail || userMsgs.length === 0) {
    ticks.value = []
    baseTicks = []
    anchors = []
    contentHeight = 0
    railOffset.value = 0
    appliedOffset = -1
    scrollable.value = false
    activeId.value = null
    hoveredId.value = null
    return
  }

  const railH = rail.clientHeight
  railHeight.value = railH
  const maxScroll = Math.max(1, sc.scrollHeight - sc.clientHeight)
  const scRect = sc.getBoundingClientRect()

  const byId = new Map<string, HTMLElement>()
  sc.querySelectorAll<HTMLElement>('[data-message-id]').forEach((el) => {
    const id = el.dataset.messageId
    if (id) byId.set(id, el)
  })

  const raw = userMsgs.map((msg, i) => {
    const el = byId.get(msg.id)
    const top = el ? el.getBoundingClientRect().top - scRect.top + sc.scrollTop : 0
    const target = Math.max(0, top - 14)
    return {
      msg,
      hasEl: Boolean(el),
      top,
      ratio: Math.min(1, target / maxScroll),
      ordinal: i + 1
    }
  })

  anchors = raw.filter((r) => r.hasEl).map((r) => ({ id: r.msg.id, top: r.top }))

  const n = raw.length
  const usable = Math.max(0, railH - PAD * 2)
  // 提问太多放不下时，把横线区域拉长，超出部分通过轨道滚动查看
  const span = Math.max(usable, n > 1 ? (n - 1) * MIN_GAP : 0)
  const ys = raw.map((r) => PAD + r.ratio * span)

  // 相邻横线之间保留最小间距，避免消息很近时重叠
  for (let i = 1; i < n; i++) {
    if (ys[i] < ys[i - 1] + MIN_GAP) ys[i] = ys[i - 1] + MIN_GAP
  }
  if (n > 0 && ys[n - 1] > PAD + span) {
    ys[n - 1] = PAD + span
    for (let i = n - 2; i >= 0; i--) {
      if (ys[i] > ys[i + 1] - MIN_GAP) ys[i] = ys[i + 1] - MIN_GAP
    }
    if (ys[0] < PAD) {
      ys[0] = PAD
      for (let i = 1; i < n; i++) {
        if (ys[i] < ys[i - 1] + MIN_GAP) ys[i] = ys[i - 1] + MIN_GAP
      }
    }
  }

  contentHeight = span + PAD * 2
  baseTicks = raw.map((r, i) => {
    const text = messageText(r.msg)
    const copyText = r.msg.blocks
      .filter((b): b is TextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
      .trim()
    return {
      id: r.msg.id,
      ordinal: r.ordinal,
      virtualY: ys[i],
      text,
      copyText,
      hasText: copyText.length > 0
    }
  })
  appliedOffset = -1

  updateActive()
  ensureActiveVisible()
  applyOffset()
}

function maxOffset(): number {
  return Math.max(0, contentHeight - railHeight.value)
}

/** 让当前激活的横线保持在轨道可视范围内，必要时自动平移轨道 */
function ensureActiveVisible(): void {
  const limit = maxOffset()
  if (limit <= 0 || baseTicks.length === 0) {
    railOffset.value = 0
    return
  }
  const tick = baseTicks.find((t) => t.id === activeId.value) ?? baseTicks[0]
  const margin = MIN_GAP * 2
  if (tick.virtualY - railOffset.value < margin) {
    railOffset.value = tick.virtualY - margin
  } else if (tick.virtualY - railOffset.value > railHeight.value - margin) {
    railOffset.value = tick.virtualY - railHeight.value + margin
  }
  railOffset.value = Math.min(Math.max(0, railOffset.value), limit)
}

/** 根据轨道滚动偏移，把虚拟坐标换算成屏幕坐标 */
function applyOffset(): void {
  const limit = maxOffset()
  if (railOffset.value < 0) railOffset.value = 0
  else if (railOffset.value > limit) railOffset.value = limit
  scrollable.value = limit > 0
  if (appliedOffset === railOffset.value && ticks.value.length === baseTicks.length) return
  appliedOffset = railOffset.value
  ticks.value = baseTicks.map((t) => ({
    id: t.id,
    ordinal: t.ordinal,
    y: t.virtualY - railOffset.value,
    text: t.text,
    copyText: t.copyText,
    hasText: t.hasText
  }))
  if (hoveredId.value) {
    const hovered = ticks.value.find((t) => t.id === hoveredId.value)
    if (!hovered || hovered.y < -MIN_GAP || hovered.y > railHeight.value + MIN_GAP) {
      hoveredId.value = null
    }
  }
}

function onWheel(e: WheelEvent): void {
  if (!scrollable.value) return
  e.preventDefault()
  let delta = e.deltaY
  if (e.deltaMode === 1) delta *= 16
  else if (e.deltaMode === 2) delta *= railHeight.value
  railOffset.value += delta
  applyOffset()
}

function updateActive(): void {
  const sc = props.scroller
  if (!sc || anchors.length === 0) {
    activeId.value = null
    return
  }
  if (sc.scrollTop <= 2) {
    activeId.value = anchors[0].id
    return
  }
  const probe = sc.scrollTop + 48
  let current = anchors[0].id
  for (const anchor of anchors) {
    if (anchor.top <= probe) current = anchor.id
    else break
  }
  activeId.value = current
}

function scheduleRecompute(): void {
  if (rafId) return
  rafId = requestAnimationFrame(() => {
    rafId = 0
    recompute()
  })
}

function onScroll(): void {
  updateActive()
  if (scrollable.value) {
    ensureActiveVisible()
    applyOffset()
  }
}

function detach(): void {
  if (observedScroller) {
    observedScroller.removeEventListener('scroll', onScroll)
    observedScroller = null
  }
  if (resizeObserver) {
    resizeObserver.disconnect()
    resizeObserver = null
  }
}

function attach(): void {
  detach()
  const sc = props.scroller
  const rail = railEl.value
  if (!sc || !rail) return
  observedScroller = sc
  sc.addEventListener('scroll', onScroll, { passive: true })

  resizeObserver = new ResizeObserver(() => scheduleRecompute())
  resizeObserver.observe(sc)
  resizeObserver.observe(rail)
  const inner = sc.querySelector('.messages-inner')
  if (inner) resizeObserver.observe(inner)

  scheduleRecompute()
}

function jumpTo(tick: Tick): void {
  const sc = props.scroller
  if (!sc) return
  const el = sc.querySelector<HTMLElement>(
    `[data-message-id="${CSS.escape(tick.id)}"]`
  )
  if (!el) return
  const elTop = el.getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop
  activeId.value = tick.id
  emit('jump')
  sc.scrollTo({ top: Math.max(0, elTop - 16), behavior: 'smooth' })
}

function cancelHide(): void {
  if (hoverTimer) {
    clearTimeout(hoverTimer)
    hoverTimer = null
  }
}

function showPreview(tick: Tick): void {
  cancelHide()
  hoveredId.value = tick.id
}

function scheduleHide(): void {
  cancelHide()
  hoverTimer = setTimeout(() => {
    hoveredId.value = null
    hoverTimer = null
  }, 140)
}

async function copyTick(tick: Tick): Promise<void> {
  if (!tick.hasText) return
  try {
    await window.api.copyText(tick.copyText)
    copiedId.value = tick.id
    showToast(`已复制第 ${tick.ordinal} 个提问`)
    if (copiedTimer) clearTimeout(copiedTimer)
    copiedTimer = setTimeout(() => {
      if (copiedId.value === tick.id) copiedId.value = null
      copiedTimer = null
    }, 1600)
  } catch {
    showToast('复制失败')
  }
}

const listKey = computed<string>(() => {
  const list = props.messages
  if (list.length === 0) return '0'
  return `${list.length}:${list[0].id}:${list[list.length - 1].id}`
})

watch(
  () => props.scroller,
  () => {
    void nextTick(attach)
  },
  { flush: 'post' }
)

watch(listKey, scheduleRecompute, { flush: 'post' })

onMounted(() => {
  attach()
})

onBeforeUnmount(() => {
  detach()
  if (rafId) cancelAnimationFrame(rafId)
  cancelHide()
  if (copiedTimer) clearTimeout(copiedTimer)
})
</script>

<template>
  <div ref="railEl" class="rail" :class="{ scrollable }" @wheel="onWheel">
    <template v-if="showRail">
      <div class="rail-clip">
        <button
          v-for="tick in ticks"
          :key="tick.id"
          type="button"
          class="rail-tick"
          :class="{ active: tick.id === activeId, hovered: tick.id === hoveredId }"
          :style="{ top: tick.y + 'px' }"
          :title="`点击跳转到第 ${tick.ordinal} 个提问`"
          @click="jumpTo(tick)"
          @mouseenter="showPreview(tick)"
          @mouseleave="scheduleHide"
          @focus="showPreview(tick)"
          @blur="scheduleHide"
        >
          <span class="rail-line" />
        </button>
      </div>

      <div
        v-if="hoveredTick"
        class="rail-preview"
        :style="{ top: previewTop + 'px' }"
        @mouseenter="cancelHide"
        @mouseleave="scheduleHide"
      >
        <div class="preview-head">
          <span class="preview-label">第 {{ hoveredTick.ordinal }} 个提问</span>
          <button
            v-if="hoveredTick.hasText"
            type="button"
            class="preview-copy"
            :title="copiedId === hoveredTick.id ? '已复制' : '复制这段提问'"
            @click="copyTick(hoveredTick)"
          >
            <Check v-if="copiedId === hoveredTick.id" :size="12" />
            <Copy v-else :size="12" />
          </button>
        </div>
        <div class="preview-text">{{ hoveredTick.text }}</div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.rail {
  position: absolute;
  top: 0;
  bottom: 0;
  right: 0;
  width: 32px;
  pointer-events: none;
  z-index: 4;
}

/* 横线太多放不下时：允许在轨道上滚动，并接管滚轮事件 */
.rail.scrollable {
  pointer-events: auto;
}

.rail-clip {
  position: absolute;
  inset: 0;
  overflow: hidden;
  pointer-events: none;
}

.rail.scrollable .rail-clip {
  -webkit-mask-image: linear-gradient(
    to bottom,
    transparent 0,
    #000 12px,
    #000 calc(100% - 12px),
    transparent 100%
  );
  mask-image: linear-gradient(
    to bottom,
    transparent 0,
    #000 12px,
    #000 calc(100% - 12px),
    transparent 100%
  );
}

.rail-tick {
  position: absolute;
  right: 4px;
  transform: translateY(-50%);
  width: 18px;
  height: 10px;
  padding: 0;
  border: none;
  background: transparent;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  cursor: pointer;
  pointer-events: auto;
}

.rail-line {
  display: block;
  width: 9px;
  height: 2px;
  border-radius: 999px;
  background: var(--text-faint);
  opacity: 0.55;
  transition: width 0.12s, background 0.12s, opacity 0.12s;
}

.rail-tick:hover .rail-line,
.rail-tick.hovered .rail-line,
.rail-tick:focus-visible .rail-line {
  width: 15px;
  opacity: 1;
  background: var(--text-secondary);
}

.rail-tick.active .rail-line {
  width: 15px;
  opacity: 1;
  background: var(--accent);
}

.rail-tick:focus-visible {
  outline: none;
}

.rail-preview {
  position: absolute;
  right: 24px;
  transform: translateY(-50%);
  width: 300px;
  max-width: min(300px, 42vw);
  padding: 8px 10px 10px;
  border-radius: 10px;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  box-shadow: var(--shadow-pop);
  pointer-events: auto;
}

.preview-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 4px;
  height: 18px;
}

.preview-label {
  font-size: 11px;
  color: var(--text-muted);
}

.preview-copy {
  width: 20px;
  height: 20px;
  border-radius: 5px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  flex-shrink: 0;
  transition: background 0.12s, color 0.12s;
}

.preview-copy:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.preview-text {
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--text-secondary);
  white-space: pre-wrap;
  word-break: break-word;
  display: -webkit-box;
  -webkit-line-clamp: 4;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
</style>
