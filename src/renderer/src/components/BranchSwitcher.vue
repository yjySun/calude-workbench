<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Check, ChevronDown, GitBranch, Loader2, Search } from 'lucide-vue-next'
import { checkoutBranch, loadGitStatus, state } from '../store'

const props = defineProps<{ workspaceId: string }>()

const open = ref(false)
const filter = ref('')
const switching = ref<string | null>(null)
const anchor = ref<HTMLElement | null>(null)
const menuPos = ref<{ left: number; top?: number; bottom?: number }>({ left: 0 })

const MENU_WIDTH = 224
const MENU_MAX_HEIGHT = 320

const git = computed(() => state.git[props.workspaceId])
const localBranches = computed<string[]>(() => git.value?.branches ?? [])

/** 远程分支名去掉远程前缀后的本地分支名 */
function localNameOfRemote(remoteBranch: string): string {
  const slash = remoteBranch.indexOf('/')
  return slash >= 0 ? remoteBranch.slice(slash + 1) : remoteBranch
}

/** 只保留本地还没有对应分支的远程分支，避免同一分支重复出现 */
const remoteBranches = computed<string[]>(() =>
  (git.value?.remoteBranches ?? []).filter(
    (b) => !localBranches.value.includes(localNameOfRemote(b))
  )
)

const totalBranches = computed(() => localBranches.value.length + remoteBranches.value.length)

const keyword = computed(() => filter.value.trim().toLowerCase())
function matchKeyword(branch: string): boolean {
  return !keyword.value || branch.toLowerCase().includes(keyword.value)
}

const filteredLocalBranches = computed<string[]>(() => localBranches.value.filter(matchKeyword))
const filteredRemoteBranches = computed<string[]>(() => remoteBranches.value.filter(matchKeyword))

const label = computed<string>(() => {
  const g = git.value
  if (!g?.isGit) return ''
  if (g.current) return g.current
  return g.detachedSha ? `@${g.detachedSha}` : 'detached'
})

const menuStyle = computed(() => ({
  left: `${menuPos.value.left}px`,
  width: `${MENU_WIDTH}px`,
  ...(menuPos.value.top !== undefined ? { top: `${menuPos.value.top}px` } : {}),
  ...(menuPos.value.bottom !== undefined ? { bottom: `${menuPos.value.bottom}px` } : {})
}))

function closeMenu(): void {
  open.value = false
  filter.value = ''
}

function toggleMenu(): void {
  if (open.value) {
    closeMenu()
    return
  }
  const el = anchor.value
  if (!el) return
  const rect = el.getBoundingClientRect()
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - MENU_WIDTH - 8))
  const openUp = rect.bottom + MENU_MAX_HEIGHT > window.innerHeight - 8 && rect.top > MENU_MAX_HEIGHT
  menuPos.value = openUp
    ? { left, bottom: window.innerHeight - rect.top + 4 }
    : { left, top: rect.bottom + 4 }
  filter.value = ''
  open.value = true
  void loadGitStatus(props.workspaceId, true)
}

async function onPick(branch: string): Promise<void> {
  if (switching.value) return
  if (branch === git.value?.current) {
    closeMenu()
    return
  }
  switching.value = branch
  try {
    const ok = await checkoutBranch(props.workspaceId, branch)
    if (ok) closeMenu()
  } finally {
    switching.value = null
  }
}

function onDocMousedown(e: MouseEvent): void {
  if (!open.value) return
  const target = e.target as Node | null
  if (!target) return
  const inMenu = target instanceof Element && target.closest('.branch-menu')
  const onAnchor = anchor.value?.contains(target) ?? false
  if (!inMenu && !onAnchor) closeMenu()
}

function onDocKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape' && open.value) closeMenu()
}

function onResize(): void {
  if (open.value) closeMenu()
}

function onFocus(): void {
  void loadGitStatus(props.workspaceId, true)
}

watch(
  () => props.workspaceId,
  (id) => {
    closeMenu()
    if (id) void loadGitStatus(id)
  }
)

onMounted(() => {
  if (props.workspaceId) void loadGitStatus(props.workspaceId)
  document.addEventListener('mousedown', onDocMousedown)
  document.addEventListener('keydown', onDocKeydown)
  window.addEventListener('resize', onResize)
  window.addEventListener('focus', onFocus)
})

onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onDocMousedown)
  document.removeEventListener('keydown', onDocKeydown)
  window.removeEventListener('resize', onResize)
  window.removeEventListener('focus', onFocus)
})
</script>

<template>
  <div v-if="git?.isGit" class="branch-switcher">
    <button
      ref="anchor"
      class="branch-pill"
      :class="{ open }"
      :title="`当前分支：${label}（点击切换）`"
      @click="toggleMenu"
    >
      <GitBranch :size="12" :stroke-width="2" />
      <span class="branch-pill-name">{{ label }}</span>
      <ChevronDown :size="11" :stroke-width="2.2" class="branch-pill-chev" :class="{ rotated: open }" />
    </button>

    <Teleport to="body">
      <div v-if="open" class="branch-menu" :style="menuStyle" @mousedown.stop>
        <div class="branch-menu-title">切换分支</div>
        <div v-if="totalBranches > 6" class="branch-search">
          <Search :size="12" :stroke-width="2" class="branch-search-icon" />
          <input
            v-model="filter"
            class="branch-search-input"
            type="text"
            placeholder="筛选分支"
            spellcheck="false"
          />
        </div>
        <div class="branch-list">
          <div v-if="!git && state.gitLoading[workspaceId]" class="branch-empty">加载中…</div>
          <div v-else-if="!git?.isGit" class="branch-empty">该目录不是 git 仓库</div>
          <div v-else-if="totalBranches === 0" class="branch-empty">暂无可用分支</div>
          <div
            v-else-if="filteredLocalBranches.length === 0 && filteredRemoteBranches.length === 0"
            class="branch-empty"
          >
            没有匹配的分支
          </div>
          <template v-if="filteredLocalBranches.length > 0">
            <div v-if="remoteBranches.length > 0" class="branch-group-title">本地分支</div>
            <button
              v-for="branch in filteredLocalBranches"
              :key="branch"
              class="branch-item"
              :class="{ active: branch === git?.current }"
              :disabled="switching !== null"
              :title="branch"
              @click="onPick(branch)"
            >
              <span class="branch-check">
                <Check v-if="branch === git?.current" :size="12" :stroke-width="2.6" />
              </span>
              <span class="branch-item-name">{{ branch }}</span>
              <Loader2
                v-if="switching === branch"
                :size="12"
                :stroke-width="2.4"
                class="branch-spin"
              />
            </button>
          </template>
          <template v-if="filteredRemoteBranches.length > 0">
            <div v-if="localBranches.length > 0" class="branch-group-title">远程分支</div>
            <button
              v-for="branch in filteredRemoteBranches"
              :key="branch"
              class="branch-item remote"
              :disabled="switching !== null"
              :title="`${branch}（切换后创建本地分支 ${localNameOfRemote(branch)}）`"
              @click="onPick(branch)"
            >
              <span class="branch-check">
                <Loader2
                  v-if="switching === branch"
                  :size="12"
                  :stroke-width="2.4"
                  class="branch-spin"
                />
              </span>
              <span class="branch-item-name">{{ branch }}</span>
              <span v-if="switching !== branch" class="branch-item-tag">远程</span>
            </button>
          </template>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.branch-switcher {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  -webkit-app-region: no-drag;
}

.branch-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 190px;
  height: 22px;
  padding: 0 6px 0 7px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-subtle);
  color: var(--text-secondary);
  font-size: 11.5px;
  font-weight: 500;
  transition: background 0.12s, color 0.12s, border-color 0.12s;
}

.branch-pill:hover,
.branch-pill.open {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: var(--accent-strong);
}

.branch-pill svg {
  flex-shrink: 0;
}

.branch-pill-name {
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.branch-pill-chev {
  color: var(--text-faint);
  transition: transform 0.15s ease;
}

.branch-pill:hover .branch-pill-chev,
.branch-pill.open .branch-pill-chev {
  color: inherit;
}

.branch-pill-chev.rotated {
  transform: rotate(180deg);
}

.branch-menu {
  position: fixed;
  z-index: 1000;
  display: flex;
  flex-direction: column;
  max-height: 320px;
  padding: 6px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  border-radius: 11px;
  box-shadow: var(--shadow-pop);
  color: var(--text);
  font-size: 12.5px;
  text-align: left;
}

.branch-menu-title {
  padding: 3px 6px 5px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.03em;
  color: var(--text-muted);
  user-select: none;
}

.branch-search {
  display: flex;
  align-items: center;
  gap: 5px;
  height: 27px;
  margin: 0 0 4px;
  padding: 0 7px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--bg-subtle);
}

.branch-search-icon {
  color: var(--text-muted);
  flex-shrink: 0;
}

.branch-search-input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  font-size: 12px;
  color: var(--text);
  padding: 0;
}

.branch-search-input::placeholder {
  color: var(--text-muted);
}

.branch-list {
  overflow-y: auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.branch-empty {
  padding: 8px 7px;
  font-size: 12px;
  color: var(--text-muted);
}

.branch-group-title {
  padding: 6px 7px 3px;
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.03em;
  color: var(--text-faint);
  user-select: none;
}

.branch-group-title:first-child {
  padding-top: 2px;
}

.branch-item-tag {
  flex-shrink: 0;
  font-size: 10px;
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--bg-active);
  color: var(--text-muted);
}

.branch-item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 7px;
  border-radius: 7px;
  text-align: left;
  color: var(--text-secondary);
  font-size: 12.5px;
  flex-shrink: 0;
  transition: background 0.1s, color 0.1s;
}

.branch-item:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text);
}

.branch-item.active {
  color: var(--text);
  font-weight: 600;
  background: var(--bg-subtle);
}

.branch-item:disabled {
  cursor: default;
  opacity: 0.75;
}

.branch-check {
  width: 14px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--accent);
  flex-shrink: 0;
}

.branch-item-name {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.branch-spin {
  color: var(--accent);
  flex-shrink: 0;
  animation: branch-rotate 0.9s linear infinite;
}

@keyframes branch-rotate {
  to {
    transform: rotate(360deg);
  }
}
</style>
