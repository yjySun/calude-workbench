<script setup lang="ts">
import { computed, ref } from 'vue'
import { ShieldAlert } from 'lucide-vue-next'
import type { PermissionRequest } from '@shared/types'
import { respondPermission, state } from '../store'

const props = defineProps<{ request: PermissionRequest }>()

const busy = ref(false)

const sessionTitle = computed(() => state.sessions[props.request.sessionId]?.title ?? '对话')
const workspace = computed(() => {
  const session = state.sessions[props.request.sessionId]
  if (!session) return undefined
  return state.workspaces.find((w) => w.id === session.workspaceId)
})

const heading = computed(
  () => props.request.title || `Claude 请求使用工具「${props.request.toolName}」`
)

const inputPretty = computed<string>(() => {
  try {
    const text = JSON.stringify(props.request.input ?? {}, null, 2)
    return text.length > 9000 ? `${text.slice(0, 9000)}\n…（内容过长已截断）` : text
  } catch {
    return String(props.request.input)
  }
})

async function respond(decision: 'allow' | 'allow_session' | 'deny'): Promise<void> {
  if (busy.value) return
  busy.value = true
  try {
    await respondPermission({
      requestId: props.request.requestId,
      decision,
      message: decision === 'deny' ? '用户拒绝了此操作' : undefined
    })
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="overlay">
    <div class="dialog" role="dialog" aria-modal="true">
      <div class="dialog-header">
        <div class="dialog-icon">
          <ShieldAlert :size="18" />
        </div>
        <div class="dialog-title-wrap">
          <div class="dialog-title">{{ heading }}</div>
          <div class="dialog-sub">
            <span class="tool-badge">{{ request.toolName }}</span>
            <span v-if="workspace" class="path-text" :title="workspace.path">
              {{ workspace.name }} / {{ sessionTitle }}
            </span>
          </div>
        </div>
      </div>

      <p v-if="request.decisionReason" class="reason">{{ request.decisionReason }}</p>
      <p v-if="request.blockedPath" class="blocked-path">涉及路径：{{ request.blockedPath }}</p>

      <div class="input-block">
        <div class="input-label">调用参数</div>
        <pre class="input-pre">{{ inputPretty }}</pre>
      </div>

      <div class="dialog-footer">
        <button class="btn ghost danger" :disabled="busy" @click="respond('deny')">拒绝</button>
        <div class="footer-right">
          <button class="btn secondary" :disabled="busy" @click="respond('allow_session')">
            本次会话始终允许
          </button>
          <button class="btn primary" :disabled="busy" @click="respond('allow')">允许一次</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  z-index: 100;
  background: var(--overlay);
  backdrop-filter: blur(3px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
}

.dialog {
  width: 580px;
  max-width: 100%;
  max-height: 86vh;
  display: flex;
  flex-direction: column;
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  border-radius: 16px;
  box-shadow: var(--shadow-dialog);
  padding: 20px 20px 16px;
}

.dialog-header {
  display: flex;
  align-items: flex-start;
  gap: 12px;
}

.dialog-icon {
  width: 34px;
  height: 34px;
  border-radius: 10px;
  background: var(--accent-soft);
  color: var(--accent);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.dialog-title-wrap {
  min-width: 0;
  flex: 1;
}

.dialog-title {
  font-size: 15px;
  font-weight: 600;
  line-height: 1.45;
  word-break: break-word;
}

.dialog-sub {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 4px;
  font-size: 12px;
  color: var(--text-muted);
  min-width: 0;
}

.tool-badge {
  font-family: var(--font-mono);
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--code-inline-bg);
  color: var(--text-secondary);
  flex-shrink: 0;
}

.path-text {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.reason {
  margin: 12px 0 0;
  font-size: 12.5px;
  color: var(--text-secondary);
  line-height: 1.6;
}

.blocked-path {
  margin: 6px 0 0;
  font-size: 12px;
  font-family: var(--font-mono);
  color: var(--text-muted);
  word-break: break-all;
}

.input-block {
  margin-top: 14px;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.input-label {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.05em;
  color: var(--text-muted);
  margin-bottom: 6px;
}

.input-pre {
  margin: 0;
  padding: 11px 13px;
  background: var(--pre-bg);
  border: 1px solid var(--border);
  border-radius: 10px;
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.55;
  color: var(--text-secondary);
  white-space: pre-wrap;
  word-break: break-word;
  overflow: auto;
  max-height: 42vh;
}

.dialog-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-top: 16px;
}

.footer-right {
  display: flex;
  align-items: center;
  gap: 8px;
}

.btn {
  height: 32px;
  padding: 0 13px;
  border-radius: 8px;
  font-size: 12.5px;
  font-weight: 500;
  transition: background 0.12s, border-color 0.12s, opacity 0.12s;
  white-space: nowrap;
}

.btn:disabled {
  opacity: 0.55;
}

.btn.primary {
  background: var(--accent);
  color: var(--on-accent);
}

.btn.primary:hover:not(:disabled) {
  background: var(--accent-hover);
}

.btn.secondary {
  border: 1px solid var(--border-strong);
  color: var(--text-secondary);
}

.btn.secondary:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text);
}

.btn.ghost {
  color: var(--text-muted);
}

.btn.ghost:hover:not(:disabled) {
  color: var(--text);
  background: var(--bg-hover);
}

.btn.ghost.danger:hover:not(:disabled) {
  color: var(--danger);
}
</style>
