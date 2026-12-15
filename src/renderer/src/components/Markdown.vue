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

  container.querySelectorAll('pre').forEach((pre) => {
    const el = pre.querySelector('code')
    if (!el) return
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

    // 为代码块套上带语言标签与复制按钮的外框
    const wrapper = document.createElement('div')
    wrapper.className = 'md-code-block'
    const head = document.createElement('div')
    head.className = 'md-code-head'
    const langEl = document.createElement('span')
    langEl.className = 'md-code-lang'
    langEl.textContent = lang || 'text'
    const copyBtn = document.createElement('button')
    copyBtn.type = 'button'
    copyBtn.className = 'md-code-copy'
    copyBtn.setAttribute('data-copy-code', '')
    copyBtn.setAttribute('title', '复制代码')
    copyBtn.innerHTML =
      '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"></rect><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"></path></svg><span>复制</span>'
    head.append(langEl, copyBtn)
    pre.parentNode?.insertBefore(wrapper, pre)
    wrapper.append(head, pre)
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

const copyTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>()

async function copyCode(btn: HTMLElement): Promise<void> {
  const code = btn.closest('.md-code-block')?.querySelector('pre code')?.textContent ?? ''
  if (!code) return
  try {
    await window.api.copyText(code)
  } catch {
    return
  }
  const label = btn.querySelector('span')
  btn.classList.add('copied')
  btn.setAttribute('title', '已复制')
  if (label) label.textContent = '已复制'
  const prev = copyTimers.get(btn)
  if (prev) clearTimeout(prev)
  copyTimers.set(
    btn,
    setTimeout(() => {
      btn.classList.remove('copied')
      btn.setAttribute('title', '复制代码')
      if (label) label.textContent = '复制'
    }, 1600)
  )
}

function onClick(event: MouseEvent): void {
  const target = event.target as HTMLElement | null
  const copyEl = target?.closest('[data-copy-code]') as HTMLElement | null
  if (copyEl) {
    event.preventDefault()
    void copyCode(copyEl)
    return
  }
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
