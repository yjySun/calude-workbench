<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import {
  AlertTriangle,
  Check,
  Copy,
  FileText,
  FolderOpen,
  Loader2,
  RefreshCw,
  X
} from 'lucide-vue-next'
import hljs from 'highlight.js'
import {
  closeFilePreview,
  refreshFilePreview,
  state
} from '../store'
import ImageViewer from './ImageViewer.vue'
import Markdown from './Markdown.vue'

const preview = computed(() => state.filePreview)

const fileName = computed(() => {
  const p = preview.value?.path ?? ''
  const idx = p.lastIndexOf('/')
  return idx >= 0 ? p.slice(idx + 1) : p
})

const dirPath = computed(() => {
  const p = preview.value?.path ?? ''
  const idx = p.lastIndexOf('/')
  return idx >= 0 ? p.slice(0, idx) : ''
})

const workspacePath = computed(() => {
  const id = preview.value?.workspaceId
  return state.workspaces.find((w) => w.id === id)?.path ?? ''
})

const absolutePath = computed(() => {
  const rel = preview.value?.path
  if (!rel) return ''
  if (rel.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(rel)) return rel
  return workspacePath.value ? `${workspacePath.value.replace(/[\\/]$/, '')}/${rel}` : rel
})

const textContent = computed<string>(() => {
  const data = preview.value?.data
  if (!data || data.kind !== 'text') return ''
  return data.content ?? ''
})

const highlighted = computed<string>(() => {
  const data = preview.value?.data
  const code = textContent.value
  if (!data || data.kind !== 'text') return ''
  const lang = data.language
  try {
    if (lang && lang !== 'plaintext' && hljs.getLanguage(lang)) {
      return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value
    }
  } catch {
    // 高亮失败时回退为纯文本
  }
  return escapeHtml(code)
})

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

const lineCount = computed(() => {
  const text = textContent.value
  if (!text) return 0
  return text.split('\n').length
})

const zoomSrc = ref('')
const copied = ref(false)
let copyTimer: ReturnType<typeof setTimeout> | null = null

async function copyContent(): Promise<void> {
  if (!textContent.value) return
  await window.api.copyText(textContent.value)
  copied.value = true
  if (copyTimer) clearTimeout(copyTimer)
  copyTimer = setTimeout(() => {
    copied.value = false
  }, 1600)
}

function reveal(): void {
  if (absolutePath.value) void window.api.revealPath(absolutePath.value)
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape' && !zoomSrc.value && state.filePreview) {
    closeFilePreview()
  }
}

onMounted(() => {
  document.addEventListener('keydown', onKeydown)
})

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKeydown)
  if (copyTimer) clearTimeout(copyTimer)
})
</script>

<template>
  <aside v-if="preview" class="preview-panel">
    <header class="preview-header">
      <div class="preview-title">
        <FileText :size="15" class="preview-icon" />
        <div class="preview-title-text">
          <span class="preview-name" :title="preview.path">{{ fileName }}</span>
          <span v-if="dirPath" class="preview-dir" :title="preview.path">{{ dirPath }}</span>
        </div>
      </div>
      <div class="preview-actions">
        <button
          v-if="preview.data?.kind === 'text'"
          class="preview-action"
          :title="copied ? '已复制' : '复制文件内容'"
          @click="copyContent"
        >
          <Check v-if="copied" :size="13" />
          <Copy v-else :size="13" />
        </button>
        <button
          class="preview-action"
          title="重新加载"
          :disabled="preview.loading"
          @click="refreshFilePreview"
        >
          <RefreshCw :size="13" :class="{ spin: preview.loading }" />
        </button>
        <button
          class="preview-action"
          title="在访达中显示"
          @click="reveal"
        >
          <FolderOpen :size="13" />
        </button>
        <button class="preview-action" title="关闭预览 (Esc)" @click="closeFilePreview">
          <X :size="14" />
        </button>
      </div>
    </header>

    <div class="preview-meta">
      <span class="preview-path" :title="preview.path">{{ preview.path }}</span>
      <span v-if="preview.data" class="preview-info">
        {{ formatSize(preview.data.size) }}
        <template v-if="preview.data.kind === 'text' && lineCount > 0">
          · {{ lineCount }} 行
        </template>
      </span>
    </div>

    <div class="preview-body">
      <div v-if="preview.loading && !preview.data" class="preview-state">
        <Loader2 :size="18" class="spin" />
        <span>正在读取文件…</span>
      </div>

      <div v-else-if="preview.error" class="preview-state error">
        <AlertTriangle :size="18" />
        <span>{{ preview.error }}</span>
      </div>

      <template v-else-if="preview.data">
        <template v-if="preview.data.kind === 'image'">
          <div class="preview-image-wrap">
            <button
              type="button"
              class="preview-image-btn"
              title="点击放大"
              @click="zoomSrc = preview.data?.dataUrl ?? ''"
            >
              <img :src="preview.data.dataUrl" :alt="fileName" />
            </button>
          </div>
        </template>

        <template v-else-if="preview.data.kind === 'binary'">
          <div class="preview-state">
            <FileText :size="18" />
            <span>二进制文件，无法预览</span>
          </div>
        </template>

        <template v-else>
          <Markdown
            v-if="preview.data.markdown"
            :content="textContent"
            class="preview-markdown"
          />
          <pre v-else class="preview-code"><code class="hljs" v-html="highlighted"></code></pre>
          <div v-if="preview.data.truncated" class="preview-truncated">
            文件过大，仅显示前 {{ formatSize(512 * 1024) }} 内容
          </div>
        </template>
      </template>
    </div>

    <ImageViewer v-if="zoomSrc" :src="zoomSrc" @close="zoomSrc = ''" />
  </aside>
</template>

<style scoped>
.preview-panel {
  width: 440px;
  flex-shrink: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg);
  border-left: 1px solid var(--border);
  position: relative;
  z-index: 4;
}

.preview-header {
  height: 52px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 0 10px 0 16px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-content);
}

.preview-title {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
}

.preview-icon {
  color: var(--text-muted);
  flex-shrink: 0;
}

.preview-title-text {
  display: flex;
  flex-direction: column;
  min-width: 0;
  line-height: 1.3;
}

.preview-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.preview-dir {
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.preview-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.preview-action {
  width: 26px;
  height: 26px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  transition: background 0.12s, color 0.12s;
}

.preview-action:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text);
}

.preview-action:disabled {
  opacity: 0.55;
}

.preview-meta {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 6px 14px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-subtle);
  font-size: 11px;
  color: var(--text-muted);
}

.preview-path {
  font-family: var(--font-mono);
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.preview-info {
  flex-shrink: 0;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.preview-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 12px 14px 20px;
}

.preview-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 48px 16px;
  font-size: 12.5px;
  color: var(--text-muted);
  text-align: center;
}

.preview-state.error {
  color: var(--danger);
}

.preview-code {
  margin: 0;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--pre-bg);
  border: 1px solid var(--border);
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--text);
  white-space: pre;
  overflow-x: auto;
  tab-size: 2;
}

.preview-code code.hljs {
  background: transparent;
  padding: 0;
  font-family: inherit;
}

.preview-markdown {
  font-size: 13px;
  line-height: 1.65;
}

.preview-image-wrap {
  display: flex;
  align-items: flex-start;
  justify-content: center;
}

.preview-image-btn {
  padding: 0;
  border-radius: 10px;
  overflow: hidden;
  border: 1px solid var(--border);
  background: var(--bg-subtle);
  cursor: zoom-in;
  max-width: 100%;
}

.preview-image-btn img {
  display: block;
  max-width: 100%;
  height: auto;
}

.preview-truncated {
  margin-top: 10px;
  padding: 7px 10px;
  border-radius: 8px;
  background: var(--warning-soft);
  border: 1px solid var(--warning-border);
  color: var(--warning-text);
  font-size: 11.5px;
}

.spin {
  animation: preview-spin 1s linear infinite;
}

@keyframes preview-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
