<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{ text: string }>()

interface StyleState {
  fg?: string
  bg?: string
  bold: boolean
  dim: boolean
  italic: boolean
  underline: boolean
  strikethrough: boolean
  inverse: boolean
}

interface Token {
  text: string
  style?: Record<string, string>
}

const ANSI_PALETTE = [
  'var(--ansi-black)',
  'var(--ansi-red)',
  'var(--ansi-green)',
  'var(--ansi-yellow)',
  'var(--ansi-blue)',
  'var(--ansi-magenta)',
  'var(--ansi-cyan)',
  'var(--ansi-white)',
  'var(--ansi-bright-black)',
  'var(--ansi-bright-red)',
  'var(--ansi-bright-green)',
  'var(--ansi-bright-yellow)',
  'var(--ansi-bright-blue)',
  'var(--ansi-bright-magenta)',
  'var(--ansi-bright-cyan)',
  'var(--ansi-bright-white)'
]

// CSI 序列、OSC 序列以及常见两字节转义
const ANSI_SEQUENCE = /\x1b(?:\[([0-?]*)[ -/]*([@-~])|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g

function createStyleState(): StyleState {
  return {
    bold: false,
    dim: false,
    italic: false,
    underline: false,
    strikethrough: false,
    inverse: false
  }
}

function color256(index: number): string {
  if (index < 16) return ANSI_PALETTE[index] ?? ''
  if (index >= 232) {
    const v = 8 + (index - 232) * 10
    return `rgb(${v}, ${v}, ${v})`
  }
  const n = index - 16
  const component = (x: number): number => (x === 0 ? 0 : 55 + x * 40)
  const r = component(Math.floor(n / 36))
  const g = component(Math.floor((n % 36) / 6))
  const b = component(n % 6)
  return `rgb(${r}, ${g}, ${b})`
}

function applySgr(state: StyleState, rawParams: string): void {
  const params = rawParams.length === 0 ? [0] : rawParams.split(';').map((p) => Number(p || '0'))
  for (let i = 0; i < params.length; i++) {
    const code = params[i]
    if (code === 0) {
      Object.assign(state, createStyleState())
    } else if (code === 1) state.bold = true
    else if (code === 2) state.dim = true
    else if (code === 3) state.italic = true
    else if (code === 4) state.underline = true
    else if (code === 7) state.inverse = true
    else if (code === 9) state.strikethrough = true
    else if (code === 22) {
      state.bold = false
      state.dim = false
    } else if (code === 23) state.italic = false
    else if (code === 24) state.underline = false
    else if (code === 27) state.inverse = false
    else if (code === 29) state.strikethrough = false
    else if (code >= 30 && code <= 37) state.fg = ANSI_PALETTE[code - 30]
    else if (code === 39) state.fg = undefined
    else if (code >= 40 && code <= 47) state.bg = ANSI_PALETTE[code - 40]
    else if (code === 49) state.bg = undefined
    else if (code >= 90 && code <= 97) state.fg = ANSI_PALETTE[8 + code - 90]
    else if (code >= 100 && code <= 107) state.bg = ANSI_PALETTE[8 + code - 100]
    else if (code === 38 || code === 48) {
      const mode = params[i + 1]
      if (mode === 5 && i + 2 < params.length) {
        const color = color256(params[i + 2])
        if (code === 38) state.fg = color
        else state.bg = color
        i += 2
      } else if (mode === 2 && i + 4 < params.length) {
        const color = `rgb(${params[i + 2]}, ${params[i + 3]}, ${params[i + 4]})`
        if (code === 38) state.fg = color
        else state.bg = color
        i += 4
      }
    }
  }
}

/** 模拟回车覆盖：同一行内后面的内容从行首覆盖前面的内容 */
function normalizeText(raw: string): string {
  const normalized = raw.replace(/\r\n/g, '\n')
  if (!normalized.includes('\r')) return normalized
  return normalized
    .split('\n')
    .map((line) => {
      if (!line.includes('\r')) return line
      const parts = line.split('\r')
      let merged = parts[0]
      for (let i = 1; i < parts.length; i++) {
        const part = parts[i]
        if (part.length === 0) continue
        merged = part.length >= merged.length ? part : part + merged.slice(part.length)
      }
      return merged
    })
    .join('\n')
}

function buildStyle(state: StyleState): Record<string, string> | undefined {
  const style: Record<string, string> = {}
  let color = state.fg
  let background = state.bg
  if (state.inverse) {
    const fg = color ?? 'var(--term-fg)'
    const bg = background ?? 'var(--term-bg)'
    color = bg
    background = fg
  }
  if (color) style.color = color
  if (background) style.backgroundColor = background
  if (state.bold) style.fontWeight = '600'
  if (state.dim) style.opacity = '0.65'
  if (state.italic) style.fontStyle = 'italic'
  const decorations: string[] = []
  if (state.underline) decorations.push('underline')
  if (state.strikethrough) decorations.push('line-through')
  if (decorations.length > 0) style.textDecoration = decorations.join(' ')
  return Object.keys(style).length > 0 ? style : undefined
}

function sameStyle(a: Record<string, string> | undefined, b: Record<string, string> | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every((key) => a[key] === b[key])
}

const tokens = computed<Token[]>(() => {
  const result: Token[] = []
  const raw = props.text ?? ''
  if (!raw) return result
  const state = createStyleState()
  const re = new RegExp(ANSI_SEQUENCE.source, 'g')
  let lastIndex = 0
  let match: RegExpExecArray | null
  const pushText = (text: string): void => {
    const normalized = normalizeText(text)
    if (!normalized) return
    const style = buildStyle(state)
    const prev = result[result.length - 1]
    if (prev && sameStyle(prev.style, style)) {
      prev.text += normalized
    } else {
      result.push({ text: normalized, style })
    }
  }
  while ((match = re.exec(raw))) {
    if (match.index > lastIndex) pushText(raw.slice(lastIndex, match.index))
    lastIndex = re.lastIndex
    if (match[2] === 'm') applySgr(state, match[1] ?? '')
  }
  if (lastIndex < raw.length) pushText(raw.slice(lastIndex))
  return result
})
</script>

<template>
  <template v-for="(token, index) in tokens" :key="index">
    <span v-if="token.style" :style="token.style">{{ token.text }}</span>
    <template v-else>{{ token.text }}</template>
  </template>
</template>
