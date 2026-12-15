<script setup lang="ts">
import { computed } from 'vue'
import { Marked } from 'marked'
import hljs from 'highlight.js'
import DOMPurify from 'dompurify'
import { activeWorkspace, openFilePreview, state } from '../store'
import {
  looksLikeAbsolutePath,
  looksLikeRelativeFilePath,
  normalizeFilePath
} from '../fileLinks'

const props = defineProps<{ content: string }>()

const marked = new Marked({
  gfm: true,
  breaks: true
})

const html = computed<string>(() => {
  const raw = marked.parse(props.content || '') as string
  const clean = DOMPurify.sanitize(raw, { ADD_ATTR: ['target'] })
  const container = document.createElement('div')
  container.innerHTML = clean

  container.querySelectorAll('pre code').forEach((node) => {
    const el = node as HTMLElement
    const code = el.textContent ?? ''
    const langClass = Array.from(el.classList).find((c) => c.startsWith('language-'))
    const lang = langClass?.slice('language-'.length)
    try {
      const result =
        lang && hljs.getLanguage(lang)
          ? hljs.highlight(code, { language: lang })
          : hljs.highlightAuto(code)
      el.innerHTML = result.value
      el.classList.add('hljs')
    } catch {
      // 高亮失败时保留纯文本
    }
  })

  container.querySelectorAll('a').forEach((a) => {
    a.setAttribute('target', '_blank')
    a.setAttribute('rel', 'noopener noreferrer')
  })

  // 把命中的工作区文件或本机绝对路径标记为可点击预览
  const workspaceId = activeWorkspace.value?.id
  const workspaceRoot = (activeWorkspace.value?.path ?? '').replace(/[\\/]$/, '')
  const files = new Set(workspaceId ? state.files[workspaceId] ?? [] : [])
  const resolveFile = (raw: string): string | null => {
    const file = normalizeFilePath(raw)
    if (!file) return null
    if (files.has(file)) return file
    if (workspaceRoot && file.startsWith(`${workspaceRoot}/`)) {
      const rel = file.slice(workspaceRoot.length + 1)
      if (files.has(rel)) return rel
    }
    if (looksLikeAbsolutePath(file)) return file
    if (looksLikeRelativeFilePath(file)) return file
    return null
  }
  const markEl = (el: HTMLElement, raw: string): void => {
    const file = resolveFile(raw)
    if (!file) return
    el.classList.add('md-file-link')
    el.setAttribute('data-file', file)
    el.setAttribute('title', `点击预览 ${file}`)
  }
  container.querySelectorAll('code').forEach((el) => {
    if (el.closest('pre')) return
    markEl(el, el.textContent ?? '')
  })
  container.querySelectorAll('a').forEach((a) => {
    const href = a.getAttribute('href')
    if (!href || /^(https?:|mailto:|#|data:)/i.test(href)) return
    let file = href
    try {
      file = decodeURIComponent(href.split('#')[0].split('?')[0])
    } catch {
      // 保留原始 href
    }
    markEl(a, file)
  })

  return container.innerHTML
})

function onClick(event: MouseEvent): void {
  const target = event.target as HTMLElement | null
  const fileEl = target?.closest('[data-file]') as HTMLElement | null
  if (fileEl) {
    event.preventDefault()
    void openFilePreview(activeWorkspace.value?.id, fileEl.getAttribute('data-file') ?? '')
    return
  }
  const anchor = target?.closest('a')
  if (!anchor) return
  event.preventDefault()
  const href = anchor.getAttribute('href')
  if (href && /^(https?:|mailto:)/.test(href)) {
    void window.api.openExternal(href)
  }
}
</script>

<template>
  <div class="md" v-html="html" @click="onClick"></div>
</template>
