<script setup lang="ts">
import { computed } from 'vue'
import { Marked } from 'marked'
import hljs from 'highlight.js'
import DOMPurify from 'dompurify'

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

  return container.innerHTML
})

function onClick(event: MouseEvent): void {
  const target = event.target as HTMLElement | null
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
