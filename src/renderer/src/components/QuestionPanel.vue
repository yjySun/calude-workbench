<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { Check, ChevronRight, X } from 'lucide-vue-next'
import type { QuestionRequest } from '@shared/types'
import { respondQuestion } from '../store'

const props = defineProps<{ request: QuestionRequest }>()

const OTHER = '\u0000other'
const busy = ref(false)
const currentIndex = ref(0)
const otherInput = ref<HTMLInputElement | null>(null)

interface AnswerState {
  selected: string[]
  otherText: string
}

const answers = ref<AnswerState[]>(
  props.request.questions.map(() => ({ selected: [], otherText: '' }))
)

const activeIndex = computed(() =>
  Math.min(currentIndex.value, props.request.questions.length - 1)
)

const current = computed(() => props.request.questions[activeIndex.value])

const isLast = computed(() => activeIndex.value >= props.request.questions.length - 1)

function isSelected(qi: number, value: string): boolean {
  return answers.value[qi]?.selected.includes(value) ?? false
}

function choose(qi: number, value: string): void {
  const stateItem = answers.value[qi]
  const question = props.request.questions[qi]
  if (!stateItem || !question) return
  if (question.multiSelect) {
    const idx = stateItem.selected.indexOf(value)
    if (idx >= 0) stateItem.selected.splice(idx, 1)
    else stateItem.selected.push(value)
  } else {
    stateItem.selected = [value]
  }
}

function chooseOther(qi: number): void {
  choose(qi, OTHER)
  if (isSelected(qi, OTHER)) {
    void nextTick(() => otherInput.value?.focus())
  }
}

function answerText(qi: number): string {
  const stateItem = answers.value[qi]
  if (!stateItem) return ''
  const labels = stateItem.selected.filter((s) => s !== OTHER)
  const other = stateItem.selected.includes(OTHER) ? stateItem.otherText.trim() : ''
  return [...labels, ...(other ? [other] : [])].join(', ')
}

const answeredCount = computed(() => {
  let count = 0
  for (let i = 0; i < props.request.questions.length; i++) {
    if (answerText(i)) count++
  }
  return count
})

const currentAnswered = computed(() => Boolean(answerText(activeIndex.value)))
const allAnswered = computed(
  () =>
    props.request.questions.length > 0 &&
    answeredCount.value === props.request.questions.length
)

const canAdvance = computed(() => (isLast.value ? allAnswered.value : currentAnswered.value))

async function submit(): Promise<void> {
  if (busy.value || !allAnswered.value) return
  busy.value = true
  const payload: Record<string, string> = {}
  props.request.questions.forEach((q, i) => {
    const text = answerText(i)
    if (text) payload[q.question] = text
  })
  try {
    await respondQuestion({
      requestId: props.request.requestId,
      answers: payload
    })
  } finally {
    busy.value = false
  }
}

async function skip(): Promise<void> {
  if (busy.value) return
  busy.value = true
  try {
    await respondQuestion({
      requestId: props.request.requestId,
      answers: {},
      skipped: true
    })
  } finally {
    busy.value = false
  }
}

function nextOrSubmit(): void {
  if (busy.value) return
  if (!isLast.value) {
    if (currentAnswered.value) currentIndex.value = activeIndex.value + 1
    return
  }
  void submit()
}

function onKeydown(e: KeyboardEvent): void {
  if (busy.value || e.metaKey || e.ctrlKey || e.altKey) return
  if (e.key === 'Escape') {
    e.preventDefault()
    void skip()
    return
  }
  const target = e.target as HTMLElement | null
  const typing =
    target &&
    (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
  if (typing) {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault()
      nextOrSubmit()
    }
    return
  }
  const question = current.value
  if (!question) return
  if (/^[1-9]$/.test(e.key)) {
    const num = Number(e.key)
    if (num <= question.options.length) {
      e.preventDefault()
      choose(activeIndex.value, question.options[num - 1].label)
    } else if (num === question.options.length + 1) {
      e.preventDefault()
      chooseOther(activeIndex.value)
    }
  } else if (e.key === 'ArrowRight') {
    if (canAdvance.value) {
      e.preventDefault()
      nextOrSubmit()
    }
  } else if (e.key === 'ArrowLeft') {
    if (activeIndex.value > 0) {
      e.preventDefault()
      currentIndex.value = activeIndex.value - 1
    }
  }
}

onMounted(() => window.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))
</script>

<template>
  <div class="question-panel">
    <div class="panel-inner">
      <div class="panel-top">
        <div class="q-tabs">
          <button
            v-for="(q, i) in request.questions"
            :key="i"
            type="button"
            class="q-tab"
            :class="{ active: i === activeIndex, answered: Boolean(answerText(i)) }"
            @click="currentIndex = i"
          >
            {{ q.header }}
          </button>
        </div>
        <div class="top-right">
          <button class="close-btn" title="取消（Esc）" :disabled="busy" @click="skip">
            <X :size="16" />
          </button>
        </div>
      </div>

      <h2 v-if="current" class="question-title">
        <span>{{ current.question }}</span>
        <span v-if="current.multiSelect" class="multi-tag">可多选</span>
      </h2>

      <div v-if="current" class="options">
        <button
          v-for="(opt, oi) in current.options"
          :key="opt.label"
          type="button"
          class="option-row"
          :class="{ selected: isSelected(activeIndex, opt.label) }"
          :aria-pressed="isSelected(activeIndex, opt.label)"
          :disabled="busy"
          @click="choose(activeIndex, opt.label)"
        >
          <span class="option-main">
            <span class="option-label-row">
              <span class="check" :class="{ multi: current.multiSelect }">
                <Check v-if="isSelected(activeIndex, opt.label)" :size="13" />
              </span>
              <span class="option-label">{{ opt.label }}</span>
            </span>
            <span v-if="opt.description" class="option-desc">{{ opt.description }}</span>
            <pre
              v-if="opt.preview && isSelected(activeIndex, opt.label)"
              class="option-preview"
            >{{ opt.preview }}</pre>
          </span>
          <span class="option-key">{{ oi + 1 }}</span>
        </button>

        <div
          class="option-row other-row"
          :class="{ selected: isSelected(activeIndex, OTHER) }"
        >
          <button
            type="button"
            class="other-head"
            :aria-pressed="isSelected(activeIndex, OTHER)"
            :disabled="busy"
            @click="chooseOther(activeIndex)"
          >
            <span class="option-main">
              <span class="option-label-row">
                <span class="check" :class="{ multi: current.multiSelect }">
                  <Check v-if="isSelected(activeIndex, OTHER)" :size="13" />
                </span>
                <span class="option-label">Other</span>
              </span>
            </span>
            <span class="option-key">{{ current.options.length + 1 }}</span>
          </button>
          <input
            v-if="isSelected(activeIndex, OTHER)"
            ref="otherInput"
            v-model="answers[activeIndex].otherText"
            class="other-input"
            type="text"
            placeholder="输入你的回答…"
            :disabled="busy"
          />
        </div>
      </div>

      <div class="panel-footer">
        <div class="footer-row">
          <button class="next-btn" :disabled="busy || !canAdvance" @click="nextOrSubmit">
            <span>{{ isLast ? '提交回答' : '下一题' }}</span>
            <ChevronRight v-if="!isLast" :size="15" />
          </button>
          <span v-if="request.questions.length > 1" class="progress">
            已回答 {{ answeredCount }} / {{ request.questions.length }}
          </span>
        </div>
        <span class="esc-hint">Esc 取消</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.question-panel {
  margin: 10px 0 2px;
  background: var(--bg-subtle);
  border: 1px solid var(--border);
  border-left: 3px solid var(--accent);
  border-radius: 10px;
}

.panel-inner {
  padding: 9px 13px 9px;
}

.panel-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.q-tabs {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex-wrap: wrap;
}

.q-tab {
  height: 23px;
  padding: 0 8px;
  border-radius: 6px;
  font-size: 11.5px;
  font-weight: 500;
  color: var(--text-muted);
  white-space: nowrap;
  transition: background 0.12s, color 0.12s;
}

.q-tab:hover {
  background: var(--bg-hover);
  color: var(--text-secondary);
}

.q-tab.active {
  background: var(--accent-soft);
  color: var(--accent-strong);
  font-weight: 600;
}

.q-tab.answered:not(.active) {
  color: var(--text-secondary);
}

.q-tab.answered:not(.active)::after {
  content: ' ✓';
  color: var(--success);
}

.top-right {
  flex-shrink: 0;
}

.close-btn {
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

.close-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text);
}

.question-title {
  margin: 7px 0 7px;
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
  font-size: 15.5px;
  font-weight: 600;
  line-height: 1.45;
  color: var(--text);
  word-break: break-word;
}

.multi-tag {
  font-size: 10.5px;
  font-weight: 500;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent-strong);
  flex-shrink: 0;
}

.options {
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.option-row {
  width: 100%;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 6px 9px;
  border-radius: 8px;
  border: 1px solid transparent;
  text-align: left;
  transition: background 0.12s, border-color 0.12s;
}

.option-row:hover:not(:disabled) {
  background: var(--bg-hover);
}

.option-row.selected {
  background: var(--accent-soft);
  border-color: var(--accent-border);
}

.option-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}

.option-label-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.check {
  width: 16px;
  height: 16px;
  border-radius: 50%;
  border: 1.5px solid var(--border-strong);
  color: var(--on-accent);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  transition: background 0.12s, border-color 0.12s;
}

.check.multi {
  border-radius: 5px;
}

.option-row.selected .check {
  background: var(--accent);
  border-color: var(--accent);
}

.option-label {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text);
  line-height: 1.4;
  word-break: break-word;
}

.option-desc {
  padding-left: 24px;
  font-size: 12px;
  color: var(--text-secondary);
  line-height: 1.45;
  word-break: break-word;
}

.option-preview {
  margin: 3px 0 0 24px;
  padding: 6px 8px;
  background: var(--pre-bg);
  border: 1px solid var(--border);
  border-radius: 7px;
  font-family: var(--font-mono);
  font-size: 10.5px;
  line-height: 1.45;
  color: var(--text-secondary);
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 140px;
  overflow: auto;
}

.option-key {
  flex-shrink: 0;
  min-width: 18px;
  text-align: right;
  font-size: 11.5px;
  color: var(--text-faint);
}

.option-row.selected .option-key {
  color: var(--accent-strong);
}

.other-row {
  flex-direction: column;
  align-items: stretch;
  gap: 0;
  padding: 0;
}

.other-head {
  width: 100%;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 6px 9px;
  text-align: left;
}

.other-head .option-label {
  font-weight: 500;
  color: var(--text-secondary);
}

.other-row.selected .other-head .option-label {
  color: var(--text);
}

.other-input {
  margin: -1px 9px 6px 33px;
  height: 29px;
  padding: 0 9px;
  border-radius: 7px;
  border: 1px solid var(--border-strong);
  background: var(--bg-elevated);
  color: var(--text);
  font-size: 12.5px;
  outline: none;
}

.other-input:focus {
  border-color: var(--accent-border);
  box-shadow: 0 0 0 2px var(--accent-soft);
}

.panel-footer {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 5px;
  margin-top: 8px;
}

.footer-row {
  display: flex;
  align-items: center;
  gap: 11px;
}

.next-btn {
  height: 29px;
  padding: 0 11px;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  border-radius: 7px;
  background: var(--accent);
  color: var(--on-accent);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  transition: background 0.12s, opacity 0.12s;
}

.next-btn:hover:not(:disabled) {
  background: var(--accent-hover);
}

.next-btn:disabled {
  opacity: 0.45;
}

.esc-hint {
  font-size: 11px;
  color: var(--text-muted);
}

.progress {
  font-size: 11px;
  color: var(--text-muted);
}
</style>
