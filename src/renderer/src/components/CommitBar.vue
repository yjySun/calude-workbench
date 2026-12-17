<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { GitCommitHorizontal, Loader2, Upload } from 'lucide-vue-next'
import { commitWorkspaceChanges, loadGitStatus, state } from '../store'

const props = defineProps<{ workspaceId: string }>()

const busy = ref<'commit' | 'push' | null>(null)

const git = computed(() => state.git[props.workspaceId])
const dirty = computed(() => Boolean(git.value?.dirty))
const changedFiles = computed(() => git.value?.changedFiles ?? 0)
const ahead = computed(() => git.value?.ahead ?? 0)
const behind = computed(() => git.value?.behind ?? 0)

const canCommit = computed(() => dirty.value && busy.value === null)
const canPush = computed(
  () => (dirty.value || ahead.value > 0 || behind.value > 0) && busy.value === null
)

const infoText = computed(() => {
  const g = git.value
  if (!g) return ''
  const parts: string[] = []
  if (dirty.value) parts.push(`${changedFiles.value} 个文件有未提交改动`)
  if (ahead.value > 0) parts.push(`领先远程 ${ahead.value} 个提交`)
  if (behind.value > 0) parts.push(`远程领先 ${behind.value} 个提交`)
  return parts.length > 0 ? parts.join(' · ') : '工作区干净'
})

const pushTitle = computed(() => {
  if (busy.value) return '正在处理，请稍候'
  if (dirty.value && behind.value > 0) return '提交所有改动，自动合并远程领先的提交并推送'
  if (dirty.value) return '提交所有改动并推送到远程'
  if (ahead.value > 0 && behind.value > 0)
    return `合并远程领先的 ${behind.value} 个提交并推送本地 ${ahead.value} 个提交`
  if (ahead.value > 0) return `推送本地领先的 ${ahead.value} 个提交`
  if (behind.value > 0) return `拉取远程领先的 ${behind.value} 个提交`
  return '没有可提交或推送的改动'
})

async function run(push: boolean): Promise<void> {
  if (busy.value) return
  busy.value = push ? 'push' : 'commit'
  try {
    await commitWorkspaceChanges(props.workspaceId, push)
  } finally {
    busy.value = null
  }
}

function refresh(): void {
  if (props.workspaceId) void loadGitStatus(props.workspaceId)
}

watch(
  () => props.workspaceId,
  (id) => {
    busy.value = null
    if (id) void loadGitStatus(id)
  }
)

onMounted(refresh)
</script>

<template>
  <div v-if="git?.isGit" class="commit-bar">
    <div class="commit-bar-info">
      <GitCommitHorizontal :size="14" :stroke-width="2" class="commit-bar-icon" />
      <span class="commit-bar-text" :class="{ dirty }">{{ infoText }}</span>
    </div>
    <div class="commit-bar-actions">
      <button
        type="button"
        class="commit-btn"
        :disabled="!canCommit"
        :title="dirty ? '提交所有改动到本地（不推送）' : '没有可提交的改动'"
        @click="run(false)"
      >
        <Loader2 v-if="busy === 'commit'" :size="13" :stroke-width="2.2" class="commit-spin" />
        <GitCommitHorizontal v-else :size="13" :stroke-width="2.2" />
        <span>Commit</span>
      </button>
      <button
        type="button"
        class="commit-btn primary"
        :disabled="!canPush"
        :title="pushTitle"
        @click="run(true)"
      >
        <Loader2 v-if="busy === 'push'" :size="13" :stroke-width="2.2" class="commit-spin" />
        <Upload v-else :size="13" :stroke-width="2.2" />
        <span>Commit &amp; Push</span>
      </button>
    </div>
  </div>
</template>

<style scoped>
.commit-bar {
  max-width: 880px;
  margin: 0 auto 6px;
  padding: 0 4px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.commit-bar-info {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 12px;
  color: var(--text-muted);
}

.commit-bar-icon {
  flex-shrink: 0;
  color: var(--text-faint);
}

.commit-bar-text {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.commit-bar-text.dirty {
  color: var(--text-secondary);
  font-weight: 500;
}

.commit-bar-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.commit-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid var(--border-strong);
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  transition: background 0.12s, color 0.12s, border-color 0.12s, opacity 0.12s;
}

.commit-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  border-color: var(--border-hover);
  color: var(--text);
}

.commit-btn.primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--on-accent);
}

.commit-btn.primary:hover:not(:disabled) {
  background: var(--accent-hover);
  border-color: var(--accent-hover);
  color: var(--on-accent);
}

.commit-btn:disabled {
  cursor: default;
  opacity: 0.5;
}

.commit-btn svg {
  flex-shrink: 0;
}

.commit-spin {
  animation: commit-rotate 0.9s linear infinite;
}

@keyframes commit-rotate {
  to {
    transform: rotate(360deg);
  }
}
</style>
