<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Cloud,
  CloudDownload,
  Copy,
  ExternalLink,
  FileDiff,
  FileText,
  GitBranch,
  GitCommitVertical,
  GitMerge,
  History,
  Loader2,
  RefreshCw,
  Search,
  Tag,
  X
} from 'lucide-vue-next'
import type {
  GitChange,
  GitChangeStatus,
  GitCommit,
  GitCommitRef,
  GitCommitStats,
  GitFileDiff,
  GitLogScope,
  GitPullScope
} from '@shared/types'
import {
  loadGitLog,
  loadGitStatus,
  pullGitRemote,
  setGitTimelineOpen,
  showToast,
  state
} from '../store'
import BranchSwitcher from './BranchSwitcher.vue'

const props = defineProps<{ workspaceId: string }>()

const STATUS_META: Record<GitChangeStatus, { letter: string; label: string; cls: string }> = {
  added: { letter: 'A', label: '新增', cls: 'added' },
  modified: { letter: 'M', label: '已修改', cls: 'modified' },
  deleted: { letter: 'D', label: '已删除', cls: 'deleted' },
  renamed: { letter: 'R', label: '已重命名', cls: 'renamed' },
  untracked: { letter: 'U', label: '未跟踪', cls: 'untracked' },
  conflicted: { letter: '!', label: '有冲突', cls: 'conflicted' }
}

function statusMeta(status: GitChangeStatus): { letter: string; label: string; cls: string } {
  return STATUS_META[status] ?? STATUS_META.modified
}

function baseName(path: string): string {
  const idx = path.lastIndexOf('/')
  return idx >= 0 ? path.slice(idx + 1) : path
}

function dirName(path: string): string {
  const idx = path.lastIndexOf('/')
  return idx >= 0 ? path.slice(0, idx) : ''
}

function cleanError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '')
}

function formatRelativeTime(ts: number): string {
  if (!ts) return ''
  const diff = Math.max(0, Date.now() - ts)
  const minute = 60_000
  const hour = 3_600_000
  const day = 86_400_000
  if (diff < minute) return '刚刚'
  if (diff < hour) return `${Math.floor(diff / minute)} 分钟前`
  if (diff < day) return `${Math.floor(diff / hour)} 小时前`
  if (diff < 2 * day) return '昨天'
  if (diff < 7 * day) return `${Math.floor(diff / day)} 天前`
  const d = new Date(ts)
  const now = new Date()
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return d.getFullYear() === now.getFullYear() ? `${mm}-${dd}` : `${d.getFullYear()}-${mm}-${dd}`
}

function formatFullTime(ts: number): string {
  if (!ts) return ''
  const d = new Date(ts)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function refTitle(ref: GitCommitRef): string {
  if (ref.type === 'head') return `当前分支：${ref.name}（点击查看该分支提交记录）`
  if (ref.type === 'branch') return `分支：${ref.name}（点击查看该分支提交记录）`
  if (ref.type === 'remote') return `远程分支：${ref.name}（点击查看该分支提交记录）`
  return `标签：${ref.name}`
}

/** 提交上的分支引用是否可点击查看该分支历史（只是查看，不会切换工作区分支） */
function isViewableRef(ref: GitCommitRef): boolean {
  return ref.type === 'head' || ref.type === 'branch' || ref.type === 'remote'
}

/** 当前时间线正在查看的分支（null 表示跟随当前分支 HEAD） */
const viewRef = ref<string | null>(null)

function onViewRef(ref: GitCommitRef): void {
  if (!isViewableRef(ref)) return
  onViewBranch(ref.type === 'head' ? null : ref.name)
}

function isHeadCommit(commit: GitCommit): boolean {
  return commit.refs.some((ref) => ref.type === 'head')
}

function authorInitial(name: string): string {
  const trimmed = name.trim()
  return trimmed ? trimmed.slice(0, 1).toUpperCase() : '?'
}

function fileTitle(change: GitChange): string {
  const meta = statusMeta(change.status)
  const rename = change.origPath ? `\n由 ${change.origPath} 重命名` : ''
  return `${change.path}\n${meta.label}${rename}\n点击查看本次提交中的差异`
}

// ---- 提交列表 ----

const log = computed(() => state.gitLog[props.workspaceId])
const git = computed(() => state.git[props.workspaceId])
const loading = computed<boolean>(() => Boolean(state.gitLogLoading[props.workspaceId]))
const loadingMore = computed<boolean>(() => Boolean(state.gitLogMoreLoading[props.workspaceId]))

const scope = ref<GitLogScope>(log.value?.scope === 'all' ? 'all' : 'head')
const filter = ref('')

/** 仅展示与当前查询目标（范围 + 分支）一致的缓存，避免切换时短暂显示旧数据 */
const currentLog = computed(() => {
  const l = log.value
  if (!l || l.scope !== scope.value) return undefined
  if (scope.value === 'all') return l
  return (l.ref ?? null) === (viewRef.value ?? null) ? l : undefined
})

function logRefParam(): string | undefined {
  return scope.value === 'head' ? viewRef.value ?? undefined : undefined
}

function isViewingRef(ref: GitCommitRef): boolean {
  if (scope.value !== 'head') return false
  if (ref.type === 'head') return viewRef.value === null
  if (ref.type === 'branch' || ref.type === 'remote') return viewRef.value === ref.name
  return false
}
const commits = computed<GitCommit[]>(() => currentLog.value?.commits ?? [])
const filteredCommits = computed<GitCommit[]>(() => {
  const kw = filter.value.trim().toLowerCase()
  if (!kw) return commits.value
  return commits.value.filter(
    (c) =>
      c.subject.toLowerCase().includes(kw) ||
      c.shortHash.toLowerCase().includes(kw) ||
      c.authorName.toLowerCase().includes(kw) ||
      (c.body ? c.body.toLowerCase().includes(kw) : false)
  )
})

const branchLabel = computed<string>(() => {
  const g = git.value
  if (!g?.isGit) return ''
  if (g.current) return g.current
  return g.detachedSha ? `@${g.detachedSha}` : 'detached'
})

const viewingBranchLabel = computed<string>(() => viewRef.value ?? branchLabel.value)

const countLabel = computed<string>(() => {
  const l = currentLog.value
  if (!l) return loading.value ? '加载中…' : ''
  if (!l.isGit) return '非 git 仓库'
  if (l.commits.length === 0) return '暂无提交'
  if (filter.value.trim()) return `${filteredCommits.value.length} / ${l.commits.length} 条`
  return l.hasMore ? `${l.commits.length}+ 条提交` : `${l.commits.length} 条提交`
})

const webBaseUrl = computed<string>(() => currentLog.value?.webUrl ?? '')

const webProviderLabel = computed<string>(() => {
  const base = webBaseUrl.value
  if (!base) return ''
  try {
    const host = new URL(base).hostname.toLowerCase()
    if (host.includes('github')) return 'GitHub'
    if (host.includes('gitlab')) return 'GitLab'
    if (host.includes('gitee')) return 'Gitee'
    if (host.includes('bitbucket')) return 'Bitbucket'
    return host
  } catch {
    return '网页'
  }
})

function commitWebUrl(commit: GitCommit): string | null {
  const base = webBaseUrl.value
  return base ? `${base}/commit/${commit.hash}` : null
}

// ---- 展开的提交与改动文件 ----

interface CommitFilesState {
  loading: boolean
  error: string | null
  files: GitChange[] | null
}

const commitFiles = reactive<Record<string, CommitFilesState>>({})
const expandedHash = ref<string | null>(null)

function filesState(hash: string): CommitFilesState | undefined {
  return commitFiles[hash]
}

async function ensureCommitFiles(hash: string, force = false): Promise<void> {
  const cur = commitFiles[hash]
  if (cur?.loading) return
  if (!force && cur && (cur.files || cur.error)) return
  const workspaceId = props.workspaceId
  commitFiles[hash] = { loading: true, error: null, files: cur?.files ?? null }
  try {
    const res = await window.api.getGitCommitFiles(workspaceId, hash)
    if (workspaceId !== props.workspaceId) return
    commitFiles[hash] = { loading: false, error: null, files: res.files }
  } catch (err) {
    if (workspaceId !== props.workspaceId) return
    commitFiles[hash] = { loading: false, error: cleanError(err), files: null }
  }
}

function resetCommitFiles(): void {
  for (const key of Object.keys(commitFiles)) delete commitFiles[key]
}

// ---- 提交改动统计 ----

interface CommitStatsState {
  loading: boolean
  error: string | null
  data: GitCommitStats | null
}

const commitStats = reactive<Record<string, CommitStatsState>>({})

function statsState(hash: string): CommitStatsState | undefined {
  return commitStats[hash]
}

async function ensureCommitStats(hash: string, force = false): Promise<void> {
  const cur = commitStats[hash]
  if (cur?.loading) return
  if (!force && cur && (cur.data || cur.error)) return
  const workspaceId = props.workspaceId
  commitStats[hash] = { loading: true, error: null, data: cur?.data ?? null }
  try {
    const data = await window.api.getGitCommitStats(workspaceId, hash)
    if (workspaceId !== props.workspaceId) return
    commitStats[hash] = { loading: false, error: null, data }
  } catch (err) {
    if (workspaceId !== props.workspaceId) return
    commitStats[hash] = { loading: false, error: cleanError(err), data: null }
  }
}

function resetCommitStats(): void {
  for (const key of Object.keys(commitStats)) delete commitStats[key]
}

// ---- 提交悬停详情卡片 ----

interface HoverCardState {
  commit: GitCommit
  left: number
  top: number
}

const HOVER_CARD_WIDTH = 372
const HOVER_CARD_EST_HEIGHT = 240
const HOVER_SHOW_DELAY = 260
const HOVER_HIDE_DELAY = 240

const hoverCard = ref<HoverCardState | null>(null)
let hoverShowTimer: ReturnType<typeof setTimeout> | null = null
let hoverHideTimer: ReturnType<typeof setTimeout> | null = null

const hoverStats = computed<CommitStatsState | undefined>(() =>
  hoverCard.value ? commitStats[hoverCard.value.commit.hash] : undefined
)

function hideHoverCardNow(): void {
  if (hoverShowTimer) {
    clearTimeout(hoverShowTimer)
    hoverShowTimer = null
  }
  if (hoverHideTimer) {
    clearTimeout(hoverHideTimer)
    hoverHideTimer = null
  }
  hoverCard.value = null
}

function computeHoverPosition(rect: DOMRect): { left: number; top: number } {
  const viewportW = window.innerWidth
  const viewportH = window.innerHeight
  const width = Math.min(HOVER_CARD_WIDTH, viewportW - 16)
  // 时间线面板贴着窗口右侧：详情卡片优先浮在面板左侧，避免遮住提交列表
  let left = rect.left - width - 10
  if (left < 8) left = rect.right - width
  left = Math.max(8, Math.min(left, viewportW - width - 8))
  const top = Math.max(8, Math.min(rect.top - 8, viewportH - HOVER_CARD_EST_HEIGHT - 8))
  return { left, top }
}

function onCommitEnter(commit: GitCommit, event: MouseEvent): void {
  if (activeFile.value) return
  void ensureCommitStats(commit.hash)
  if (hoverHideTimer) {
    clearTimeout(hoverHideTimer)
    hoverHideTimer = null
  }
  if (hoverShowTimer) clearTimeout(hoverShowTimer)
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  hoverShowTimer = setTimeout(() => {
    hoverShowTimer = null
    hoverCard.value = { commit, ...computeHoverPosition(rect) }
  }, HOVER_SHOW_DELAY)
}

function onCommitLeave(): void {
  if (hoverShowTimer) {
    clearTimeout(hoverShowTimer)
    hoverShowTimer = null
  }
  if (hoverHideTimer) clearTimeout(hoverHideTimer)
  hoverHideTimer = setTimeout(() => {
    hoverHideTimer = null
    hoverCard.value = null
  }, HOVER_HIDE_DELAY)
}

function onCardEnter(): void {
  if (hoverHideTimer) {
    clearTimeout(hoverHideTimer)
    hoverHideTimer = null
  }
}

function onCardLeave(): void {
  if (hoverHideTimer) clearTimeout(hoverHideTimer)
  hoverHideTimer = setTimeout(() => {
    hoverHideTimer = null
    hoverCard.value = null
  }, 140)
}

function onWindowResize(): void {
  hideHoverCardNow()
  closePullMenu()
}

const copiedHash = ref<string | null>(null)
let copyTimer: ReturnType<typeof setTimeout> | null = null

async function copyHash(commit: GitCommit): Promise<void> {
  try {
    await window.api.copyText(commit.shortHash)
    copiedHash.value = commit.hash
    showToast(`已复制提交哈希 ${commit.shortHash}`)
    if (copyTimer) clearTimeout(copyTimer)
    copyTimer = setTimeout(() => {
      copyTimer = null
      if (copiedHash.value === commit.hash) copiedHash.value = null
    }, 1600)
  } catch {
    showToast('复制失败')
  }
}

function openCommitOnWeb(commit: GitCommit): void {
  const url = commitWebUrl(commit)
  if (url) void window.api.openExternal(url)
}

function toggleCommit(hash: string): void {
  hideHoverCardNow()
  if (expandedHash.value === hash) {
    expandedHash.value = null
    return
  }
  expandedHash.value = hash
  void ensureCommitFiles(hash)
  void ensureCommitStats(hash)
}

watch(
  currentLog,
  () => {
    const list = commits.value
    if (hoverCard.value && !list.some((c) => c.hash === hoverCard.value?.commit.hash)) {
      hideHoverCardNow()
    }
    if (expandedHash.value && !list.some((c) => c.hash === expandedHash.value)) {
      expandedHash.value = null
    }
  },
  { immediate: true }
)

// ---- 提交内文件的 diff ----

interface ActiveCommitFile {
  commit: GitCommit
  file: GitChange
}

const activeFile = ref<ActiveCommitFile | null>(null)
const diffData = ref<GitFileDiff | null>(null)
const diffLoading = ref(false)
const diffError = ref<string | null>(null)
let diffSeq = 0

async function loadCommitDiff(): Promise<void> {
  const cur = activeFile.value
  if (!cur) return
  const seq = ++diffSeq
  diffLoading.value = true
  diffError.value = null
  try {
    const data = await window.api.getGitCommitDiff(props.workspaceId, {
      hash: cur.commit.hash,
      path: cur.file.path,
      status: cur.file.status,
      origPath: cur.file.origPath
    })
    if (seq !== diffSeq) return
    diffData.value = data
  } catch (err) {
    if (seq !== diffSeq) return
    diffData.value = null
    diffError.value = cleanError(err)
  } finally {
    if (seq === diffSeq) diffLoading.value = false
  }
}

function openCommitDiff(commit: GitCommit, file: GitChange): void {
  hideHoverCardNow()
  activeFile.value = { commit, file }
  diffData.value = null
  diffError.value = null
  void loadCommitDiff()
}

function closeCommitDiff(): void {
  diffSeq++
  activeFile.value = null
  diffData.value = null
  diffLoading.value = false
  diffError.value = null
}

interface DiffLineRow {
  kind: 'add' | 'del' | 'ctx'
  oldNo: string
  newNo: string
  text: string
}

interface DiffHunkRow {
  kind: 'hunk'
  text: string
}

type DiffRow = DiffLineRow | DiffHunkRow

const diffRows = computed<DiffRow[]>(() => {
  const data = diffData.value
  if (!data) return []
  const rows: DiffRow[] = []
  for (const hunk of data.hunks) {
    rows.push({ kind: 'hunk', text: hunk.header })
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(hunk.header)
    let oldNo = match ? Number(match[1]) : 1
    let newNo = match ? Number(match[2]) : 1
    for (const line of hunk.lines) {
      if (line.kind === 'add') {
        rows.push({ kind: 'add', oldNo: '', newNo: String(newNo++), text: line.text })
      } else if (line.kind === 'del') {
        rows.push({ kind: 'del', oldNo: String(oldNo++), newNo: '', text: line.text })
      } else {
        rows.push({ kind: 'ctx', oldNo: String(oldNo++), newNo: String(newNo++), text: line.text })
      }
    }
  }
  return rows
})

// ---- 拉取远端更新 ----

const pulling = ref<GitPullScope | null>(null)
const pullMenuOpen = ref(false)
const pullAnchor = ref<HTMLElement | null>(null)
const pullMenuPos = ref<{ left: number; top: number }>({ left: 0, top: 0 })
const PULL_MENU_WIDTH = 252

const canPull = computed<boolean>(() => Boolean(git.value?.isGit || currentLog.value?.isGit))

const pullTitle = computed<string>(() => {
  if (pulling.value) return '正在拉取远端更新，请稍候'
  if (!canPull.value) return '当前工作区不是 git 仓库'
  if (scope.value === 'all') return '拉取远端更新：fetch 所有远端并更新本地分支'
  return `拉取当前分支 ${branchLabel.value || ''} 的远端更新`.trim()
})

function closePullMenu(): void {
  pullMenuOpen.value = false
}

function togglePullMenu(): void {
  if (pulling.value) return
  if (pullMenuOpen.value) {
    closePullMenu()
    return
  }
  const el = pullAnchor.value
  if (!el) return
  const rect = el.getBoundingClientRect()
  const left = Math.max(
    8,
    Math.min(rect.right - PULL_MENU_WIDTH, window.innerWidth - PULL_MENU_WIDTH - 8)
  )
  pullMenuPos.value = { left, top: rect.bottom + 4 }
  pullMenuOpen.value = true
}

async function runPull(target: GitPullScope): Promise<void> {
  if (pulling.value) return
  closePullMenu()
  pulling.value = target
  try {
    await pullGitRemote(props.workspaceId, target)
  } finally {
    pulling.value = null
  }
}

function pullByScope(): void {
  if (!canPull.value) return
  void runPull(scope.value === 'all' ? 'all' : 'current')
}

function pickPull(target: GitPullScope): void {
  void runPull(target)
}

function onDocMousedown(e: MouseEvent): void {
  if (!pullMenuOpen.value) return
  const target = e.target as Node | null
  if (!target) return
  const inMenu = target instanceof Element && target.closest('.tl-pull-menu')
  const onAnchor = pullAnchor.value?.contains(target) ?? false
  if (!inMenu && !onAnchor) closePullMenu()
}

// ---- 加载 / 切换 / 快捷键 ----

function refreshNow(): void {
  void loadGitLog(props.workspaceId, {
    force: true,
    all: scope.value === 'all',
    ref: logRefParam()
  })
  void loadGitStatus(props.workspaceId, true)
}

function loadMore(): void {
  if (loadingMore.value) return
  void loadGitLog(props.workspaceId, {
    more: true,
    all: scope.value === 'all',
    ref: logRefParam()
  })
}

function setScope(next: GitLogScope): void {
  if (scope.value === next) return
  hideHoverCardNow()
  scope.value = next
  filter.value = ''
  expandedHash.value = null
  closeCommitDiff()
  void loadGitLog(props.workspaceId, {
    force: true,
    all: next === 'all',
    ref: next === 'head' ? viewRef.value ?? undefined : undefined
  })
}

function onViewBranch(branch: string | null): void {
  if (scope.value === 'head' && (viewRef.value ?? null) === branch && currentLog.value) return
  hideHoverCardNow()
  scope.value = 'head'
  viewRef.value = branch
  filter.value = ''
  expandedHash.value = null
  closeCommitDiff()
  void loadGitLog(props.workspaceId, {
    force: true,
    all: false,
    ref: branch ?? undefined
  })
}

function closePanel(): void {
  closePullMenu()
  setGitTimelineOpen(false)
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key !== 'Escape') return
  // 分支切换菜单打开时，Esc 交给 BranchSwitcher 关闭菜单，不关闭整个时间线
  if (document.querySelector('.branch-menu')) return
  if (pullMenuOpen.value) {
    closePullMenu()
    e.stopPropagation()
  } else if (activeFile.value) {
    closeCommitDiff()
    e.stopPropagation()
  } else if (filter.value) {
    filter.value = ''
    e.stopPropagation()
  } else {
    closePanel()
    e.stopPropagation()
  }
}

watch(
  () => props.workspaceId,
  (id) => {
    hideHoverCardNow()
    closePullMenu()
    closeCommitDiff()
    resetCommitFiles()
    resetCommitStats()
    expandedHash.value = null
    filter.value = ''
    const cached = state.gitLog[id]
    scope.value = cached?.scope === 'all' ? 'all' : 'head'
    viewRef.value = cached?.scope === 'head' ? cached.ref ?? null : null
    if (id) refreshNow()
  }
)

/** 正在查看的分支被删除后回退到当前分支 */
watch(
  () => git.value,
  (g) => {
    const ref = viewRef.value
    if (!ref || !g?.isGit) return
    if (g.branches.includes(ref) || g.remoteBranches.includes(ref)) return
    onViewBranch(null)
  }
)

let pollTimer: ReturnType<typeof setInterval> | null = null

onMounted(() => {
  const cached = state.gitLog[props.workspaceId]
  scope.value = cached?.scope === 'all' ? 'all' : 'head'
  viewRef.value = cached?.scope === 'head' ? cached.ref ?? null : null
  refreshNow()
  document.addEventListener('keydown', onKeydown, true)
  document.addEventListener('mousedown', onDocMousedown)
  window.addEventListener('resize', onWindowResize)
  // 面板打开期间定期刷新，捕获在终端或外部工具里产生的新提交
  pollTimer = setInterval(() => {
    if (document.hidden || loading.value || activeFile.value) return
    void loadGitLog(props.workspaceId, {
      force: true,
      all: scope.value === 'all',
      ref: logRefParam()
    })
  }, 5000)
})

onBeforeUnmount(() => {
  if (pollTimer) clearInterval(pollTimer)
  if (hoverShowTimer) clearTimeout(hoverShowTimer)
  if (hoverHideTimer) clearTimeout(hoverHideTimer)
  if (copyTimer) clearTimeout(copyTimer)
  hoverCard.value = null
  document.removeEventListener('keydown', onKeydown, true)
  document.removeEventListener('mousedown', onDocMousedown)
  window.removeEventListener('resize', onWindowResize)
  diffSeq++
})
</script>

<template>
  <aside class="tl-panel">
    <header class="tl-header">
      <div class="tl-header-title">
        <History :size="15" class="tl-header-icon" />
        <span>时间线</span>
      </div>
      <div class="tl-header-actions">
        <div v-if="!activeFile" ref="pullAnchor" class="tl-pull" :class="{ disabled: !canPull }">
          <button
            type="button"
            class="tl-pull-btn"
            :disabled="pulling !== null || !canPull"
            :title="pullTitle"
            @click="pullByScope"
          >
            <Loader2 v-if="pulling" :size="13" class="spin" />
            <CloudDownload v-else :size="13" />
            <span>{{ pulling ? '拉取中' : '拉取' }}</span>
          </button>
          <button
            type="button"
            class="tl-pull-caret"
            :disabled="pulling !== null || !canPull"
            title="选择拉取范围"
            @click.stop="togglePullMenu"
          >
            <ChevronDown :size="11" :stroke-width="2.2" />
          </button>
        </div>
        <button
          v-if="!activeFile"
          type="button"
          class="tl-icon-btn"
          title="刷新提交历史"
          :disabled="loading"
          @click="refreshNow"
        >
          <RefreshCw :size="14" :class="{ spin: loading }" />
        </button>
        <button type="button" class="tl-icon-btn" title="关闭 (Esc)" @click="closePanel">
          <X :size="15" />
        </button>
      </div>
    </header>

    <div class="tl-meta">
      <BranchSwitcher
        v-if="git?.isGit"
        :workspace-id="workspaceId"
        view-only
        :model-value="viewRef"
        @view="onViewBranch"
      />
      <span v-else class="tl-branch" :title="`当前分支：${branchLabel || '-'}`">
        <GitBranch :size="12" />
        <span class="tl-branch-name">{{ branchLabel || '—' }}</span>
      </span>
      <div class="tl-scope" role="tablist" aria-label="提交范围">
        <button
          type="button"
          role="tab"
          class="tl-scope-btn"
          :class="{ active: scope === 'head' }"
          :aria-selected="scope === 'head'"
          :title="`仅查看分支 ${viewingBranchLabel || ''} 的提交记录`.trim()"
          @click="setScope('head')"
        >
          分支历史
        </button>
        <button
          type="button"
          role="tab"
          class="tl-scope-btn"
          :class="{ active: scope === 'all' }"
          :aria-selected="scope === 'all'"
          title="查看所有分支与标签上的提交"
          @click="setScope('all')"
        >
          全部分支
        </button>
      </div>
      <span class="tl-count">{{ countLabel }}</span>
    </div>

    <!-- 提交时间线 -->
    <template v-if="!activeFile">
      <div v-if="currentLog?.isGit && commits.length > 0" class="tl-search-wrap">
        <div class="tl-search">
          <Search :size="12" class="tl-search-icon" />
          <input
            v-model="filter"
            class="tl-search-input"
            type="text"
            placeholder="筛选提交信息、作者或哈希"
            spellcheck="false"
          />
          <button
            v-if="filter"
            type="button"
            class="tl-search-clear"
            title="清空筛选"
            @click="filter = ''"
          >
            <X :size="12" />
          </button>
        </div>
      </div>

      <div class="tl-body" @scroll="hideHoverCardNow">
        <div v-if="!currentLog && loading" class="tl-state">
          <Loader2 :size="18" class="spin" />
          <span>正在读取提交历史…</span>
        </div>
        <div v-else-if="!currentLog" class="tl-state">
          <History :size="20" />
          <span>无法读取提交历史，请点击右上角刷新重试</span>
        </div>
        <div v-else-if="!currentLog.isGit" class="tl-state">
          <History :size="20" />
          <span>当前工作区不是 git 仓库</span>
        </div>
        <div v-else-if="commits.length === 0" class="tl-state">
          <History :size="20" />
          <span>还没有任何提交</span>
        </div>
        <div v-else-if="filteredCommits.length === 0" class="tl-state">
          <Search :size="20" />
          <span>没有匹配的提交</span>
        </div>
        <template v-else>
          <div class="tl-list">
            <div
              v-for="(commit, idx) in filteredCommits"
              :key="commit.hash"
              class="tl-item"
              :class="{
                expanded: expandedHash === commit.hash,
                head: isHeadCommit(commit),
                first: idx === 0,
                last: idx === filteredCommits.length - 1
              }"
            >
              <button
                type="button"
                class="tl-commit"
                :aria-label="commit.subject"
                :aria-expanded="expandedHash === commit.hash"
                @mouseenter="onCommitEnter(commit, $event)"
                @mouseleave="onCommitLeave"
                @click="toggleCommit(commit.hash)"
              >
                <span class="tl-subject">{{ commit.subject }}</span>
                <span
                  v-if="commit.refs.length > 0 || commit.parents.length > 1"
                  class="tl-inline-meta"
                >
                  <span v-if="commit.parents.length > 1" class="tl-merge" title="合并提交">
                    <GitMerge :size="11" :stroke-width="2.2" />
                  </span>
                  <span
                    v-for="ref in commit.refs.slice(0, 2)"
                    :key="`${ref.type}:${ref.name}`"
                    class="tl-ref"
                    :class="[
                      `tl-ref-${ref.type}`,
                      { viewable: isViewableRef(ref), viewing: isViewingRef(ref) }
                    ]"
                    :title="refTitle(ref)"
                    @click.stop="onViewRef(ref)"
                  >
                    <GitBranch
                      v-if="ref.type === 'head' || ref.type === 'branch'"
                      :size="10"
                      :stroke-width="2.2"
                    />
                    <Tag v-else-if="ref.type === 'tag'" :size="10" :stroke-width="2.2" />
                    <Cloud v-else :size="10" :stroke-width="2.2" />
                    <span class="tl-ref-name">{{ ref.name }}</span>
                  </span>
                </span>
                <ChevronDown v-if="expandedHash === commit.hash" :size="13" class="tl-chev" />
                <ChevronRight v-else :size="13" class="tl-chev" />
              </button>

              <div v-if="expandedHash === commit.hash" class="tl-expand">
                <div v-if="commit.body" class="tl-commit-body">{{ commit.body }}</div>
                <div class="tl-expand-head">
                  <span>改动文件</span>
                  <span
                    v-if="filesState(commit.hash)?.files"
                    class="tl-expand-count"
                    >{{ filesState(commit.hash)?.files?.length }}</span
                  >
                  <button
                    type="button"
                    class="tl-expand-refresh"
                    title="重新读取改动文件"
                    :disabled="filesState(commit.hash)?.loading"
                    @click.stop="ensureCommitFiles(commit.hash, true)"
                  >
                    <RefreshCw
                      :size="11"
                      :class="{ spin: filesState(commit.hash)?.loading }"
                    />
                  </button>
                </div>

                <div
                  v-if="statsState(commit.hash)?.data || statsState(commit.hash)?.loading"
                  class="tl-expand-stats"
                >
                  <template v-if="statsState(commit.hash)?.data">
                    已更改 {{ statsState(commit.hash)?.data?.files }} 个文件，
                    <span class="tl-stat-add"
                      >{{ statsState(commit.hash)?.data?.insertions }} 行插入(+)</span
                    >，
                    <span class="tl-stat-del"
                      >{{ statsState(commit.hash)?.data?.deletions }} 个删除(-)</span
                    >
                  </template>
                  <span v-else>正在统计改动…</span>
                </div>

                <div v-if="filesState(commit.hash)?.loading" class="tl-expand-state">
                  <Loader2 :size="13" class="spin" />
                  <span>正在读取改动文件…</span>
                </div>
                <div v-else-if="filesState(commit.hash)?.error" class="tl-expand-state error">
                  <span>{{ filesState(commit.hash)?.error }}</span>
                  <button
                    type="button"
                    class="tl-retry"
                    @click.stop="ensureCommitFiles(commit.hash, true)"
                  >
                    重试
                  </button>
                </div>
                <div
                  v-else-if="filesState(commit.hash)?.files?.length === 0"
                  class="tl-expand-state"
                >
                  <span>该提交没有文件改动</span>
                </div>
                <template v-else-if="filesState(commit.hash)?.files">
                  <button
                    v-for="file in filesState(commit.hash)?.files ?? []"
                    :key="`${file.path}|${file.origPath ?? ''}`"
                    type="button"
                    class="tl-file"
                    :title="fileTitle(file)"
                    @click="openCommitDiff(commit, file)"
                  >
                    <FileText :size="13" class="tl-file-icon" />
                    <span class="tl-file-name" :class="statusMeta(file.status).cls">{{
                      baseName(file.path)
                    }}</span>
                    <span v-if="dirName(file.path)" class="tl-file-dir" :title="file.path">{{
                      dirName(file.path)
                    }}</span>
                    <span
                      class="tl-file-badge"
                      :class="statusMeta(file.status).cls"
                      :title="statusMeta(file.status).label"
                      >{{ statusMeta(file.status).letter }}</span
                    >
                  </button>
                </template>
              </div>
            </div>
          </div>

          <div v-if="currentLog.hasMore" class="tl-more">
            <button type="button" class="tl-more-btn" :disabled="loadingMore" @click="loadMore">
              <Loader2 v-if="loadingMore" :size="13" class="spin" />
              <span>{{ loadingMore ? '加载中…' : '加载更多提交' }}</span>
            </button>
          </div>
        </template>
      </div>
    </template>

    <!-- 提交内文件 diff -->
    <template v-else>
      <div class="tl-diff-bar">
        <button
          type="button"
          class="tl-icon-btn"
          title="返回提交时间线 (Esc)"
          @click="closeCommitDiff"
        >
          <ArrowLeft :size="14" />
        </button>
        <div class="tl-diff-title">
          <span
            class="tl-diff-name"
            :class="statusMeta(activeFile.file.status).cls"
            :title="
              activeFile.file.origPath
                ? `${activeFile.file.path} ← ${activeFile.file.origPath}`
                : activeFile.file.path
            "
            >{{ baseName(activeFile.file.path) }}</span
          >
          <span
            v-if="dirName(activeFile.file.path)"
            class="tl-diff-dir"
            :title="activeFile.file.path"
            >{{ dirName(activeFile.file.path) }}</span
          >
        </div>
        <span
          class="tl-diff-badge"
          :class="statusMeta(activeFile.file.status).cls"
          :title="statusMeta(activeFile.file.status).label"
          >{{ statusMeta(activeFile.file.status).letter }}</span
        >
        <div class="tl-diff-actions">
          <button
            type="button"
            class="tl-icon-btn"
            title="重新读取差异"
            :disabled="diffLoading"
            @click="loadCommitDiff"
          >
            <RefreshCw :size="13" :class="{ spin: diffLoading }" />
          </button>
        </div>
      </div>
      <div class="tl-diff-sub">
        <div class="tl-diff-subject" :title="activeFile.commit.subject">
          <span class="tl-diff-sha">{{ activeFile.commit.shortHash }}</span>
          <span>{{ activeFile.commit.subject }}</span>
        </div>
        <div class="tl-diff-submeta">
          <span>{{ activeFile.commit.authorName }}</span>
          <span>·</span>
          <span :title="formatFullTime(activeFile.commit.authoredAt)">{{
            formatFullTime(activeFile.commit.authoredAt)
          }}</span>
          <span v-if="activeFile.file.origPath" class="tl-diff-note">
            由 {{ activeFile.file.origPath }} 重命名
          </span>
          <span v-if="diffData?.truncated" class="tl-diff-trunc">内容过大，已截断显示</span>
        </div>
      </div>

      <div class="tl-diff-body">
        <div v-if="diffLoading && !diffData" class="tl-state">
          <Loader2 :size="18" class="spin" />
          <span>正在读取差异…</span>
        </div>
        <div v-else-if="diffError" class="tl-state error">
          <FileDiff :size="18" />
          <span>{{ diffError }}</span>
        </div>
        <div v-else-if="diffData?.binary" class="tl-state">
          <FileDiff :size="18" />
          <span>二进制文件，无法显示差异</span>
        </div>
        <div v-else-if="diffData && diffRows.length === 0" class="tl-state">
          <FileDiff :size="18" />
          <span>{{ diffData.note || '没有内容差异' }}</span>
        </div>
        <div v-else class="tl-diff-scroll">
          <template v-for="(row, idx) in diffRows" :key="idx">
            <div v-if="row.kind === 'hunk'" class="diff-hunk">{{ row.text }}</div>
            <div v-else class="diff-line" :class="row.kind">
              <span class="diff-ln">{{ row.oldNo }}</span>
              <span class="diff-ln">{{ row.newNo }}</span>
              <span class="diff-sign">{{
                row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' '
              }}</span>
              <span class="diff-text">{{ row.text || ' ' }}</span>
            </div>
          </template>
        </div>
      </div>
    </template>
  </aside>

  <!-- 拉取远端更新菜单 -->
  <Teleport to="body">
    <div
      v-if="pullMenuOpen"
      class="tl-pull-menu"
      :style="{ left: `${pullMenuPos.left}px`, top: `${pullMenuPos.top}px` }"
      @mousedown.stop
    >
      <div class="tl-pull-menu-title">拉取远端更新到本地</div>
      <button type="button" class="tl-pull-menu-item" @click="pickPull('current')">
        <GitBranch :size="12" :stroke-width="2.2" />
        <span class="tl-pull-menu-text">
          <span class="tl-pull-menu-label">拉取当前分支</span>
          <span class="tl-pull-menu-hint">{{ branchLabel || '—' }} · 从上游合并到本地</span>
        </span>
      </button>
      <button type="button" class="tl-pull-menu-item" @click="pickPull('all')">
        <CloudDownload :size="12" :stroke-width="2.2" />
        <span class="tl-pull-menu-text">
          <span class="tl-pull-menu-label">拉取全部分支</span>
          <span class="tl-pull-menu-hint">获取所有远端更新并快进本地分支</span>
        </span>
      </button>
    </div>
  </Teleport>

  <!-- 悬停提交详情卡片 -->
  <Teleport to="body">
    <div
      v-if="hoverCard"
      class="tl-hover"
      :style="{ left: `${hoverCard.left}px`, top: `${hoverCard.top}px` }"
      @mouseenter="onCardEnter"
      @mouseleave="onCardLeave"
    >
      <div class="tl-hover-top">
        <span class="tl-hover-avatar">{{ authorInitial(hoverCard.commit.authorName) }}</span>
        <span class="tl-hover-author" :title="hoverCard.commit.authorEmail">{{
          hoverCard.commit.authorName
        }}</span>
        <span class="tl-hover-dot">·</span>
        <span class="tl-hover-time">
          <Clock :size="12" :stroke-width="2" />
          <span>{{ formatRelativeTime(hoverCard.commit.authoredAt) }}</span>
        </span>
        <span class="tl-hover-date">({{ formatFullTime(hoverCard.commit.authoredAt) }})</span>
      </div>

      <div class="tl-hover-subject">{{ hoverCard.commit.subject }}</div>
      <div v-if="hoverCard.commit.body" class="tl-hover-body">{{
        hoverCard.commit.body
      }}</div>

      <div class="tl-hover-stats">
        <template v-if="hoverStats?.data">
          已更改 {{ hoverStats.data.files }} 个文件，
          <span class="tl-stat-add">{{ hoverStats.data.insertions }} 行插入(+)</span>，
          <span class="tl-stat-del">{{ hoverStats.data.deletions }} 个删除(-)</span>
        </template>
        <span v-else-if="hoverStats?.loading">正在统计改动…</span>
        <span v-else-if="hoverStats?.error">无法统计改动</span>
        <span v-else-if="hoverCard.commit.parents.length > 1">合并提交</span>
      </div>

      <div v-if="hoverCard.commit.refs.length > 0" class="tl-hover-refs">
        <span
          v-for="ref in hoverCard.commit.refs"
          :key="`${ref.type}:${ref.name}`"
          class="tl-ref"
          :class="[
            `tl-ref-${ref.type}`,
            { viewable: isViewableRef(ref), viewing: isViewingRef(ref) }
          ]"
          :title="refTitle(ref)"
          @click="onViewRef(ref)"
        >
          <GitBranch
            v-if="ref.type === 'head' || ref.type === 'branch'"
            :size="11"
            :stroke-width="2.2"
          />
          <Tag v-else-if="ref.type === 'tag'" :size="11" :stroke-width="2.2" />
          <Cloud v-else :size="11" :stroke-width="2.2" />
          <span class="tl-ref-name">{{ ref.name }}</span>
        </span>
      </div>

      <div class="tl-hover-footer">
        <span class="tl-hover-sha">
          <GitCommitVertical :size="12" :stroke-width="2" />
          <span>{{ hoverCard.commit.shortHash }}</span>
        </span>
        <button
          type="button"
          class="tl-hover-copy"
          :title="copiedHash === hoverCard.commit.hash ? '已复制' : '复制提交哈希'"
          @click="copyHash(hoverCard.commit)"
        >
          <Check v-if="copiedHash === hoverCard.commit.hash" :size="12" />
          <Copy v-else :size="12" />
        </button>
        <template v-if="commitWebUrl(hoverCard.commit)">
          <span class="tl-hover-sep">|</span>
          <button
            type="button"
            class="tl-hover-link"
            :title="commitWebUrl(hoverCard.commit) ?? ''"
            @click="openCommitOnWeb(hoverCard.commit)"
          >
            <ExternalLink :size="12" />
            <span>在 {{ webProviderLabel }} 上打开</span>
          </button>
        </template>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.tl-panel {
  width: 408px;
  flex-shrink: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg);
  border-left: 1px solid var(--border);
  position: relative;
  z-index: 4;
}

.tl-header {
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

.tl-header-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  min-width: 0;
}

.tl-header-icon {
  color: var(--text-muted);
  flex-shrink: 0;
}

.tl-header-actions,
.tl-diff-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.tl-pull {
  display: inline-flex;
  align-items: center;
  height: 26px;
  margin-right: 2px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--bg-subtle);
  overflow: hidden;
  transition: border-color 0.12s, background 0.12s;
}

.tl-pull:hover:not(.disabled) {
  border-color: var(--accent-border);
  background: var(--accent-soft);
}

.tl-pull.disabled {
  opacity: 0.55;
}

.tl-pull-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 100%;
  padding: 0 6px 0 7px;
  font-size: 11.5px;
  font-weight: 500;
  color: var(--text-secondary);
  white-space: nowrap;
  transition: color 0.12s;
}

.tl-pull-btn:hover:not(:disabled),
.tl-pull-caret:hover:not(:disabled) {
  color: var(--accent-strong);
}

.tl-pull-caret {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 100%;
  border-left: 1px solid var(--border);
  color: var(--text-faint);
  transition: color 0.12s;
}

.tl-pull-btn:disabled,
.tl-pull-caret:disabled {
  cursor: default;
}

.tl-pull-menu {
  position: fixed;
  z-index: 1100;
  width: 252px;
  padding: 6px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  border-radius: 11px;
  box-shadow: var(--shadow-pop);
  color: var(--text);
  font-size: 12.5px;
  text-align: left;
}

.tl-pull-menu-title {
  padding: 3px 6px 5px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--text-muted);
  user-select: none;
}

.tl-pull-menu-item {
  width: 100%;
  display: flex;
  align-items: flex-start;
  gap: 7px;
  padding: 6px 7px;
  border-radius: 7px;
  text-align: left;
  color: var(--text-secondary);
  transition: background 0.1s, color 0.1s;
}

.tl-pull-menu-item:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.tl-pull-menu-item svg {
  flex-shrink: 0;
  margin-top: 1px;
  color: var(--text-muted);
}

.tl-pull-menu-text {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.tl-pull-menu-label {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--text);
}

.tl-pull-menu-hint {
  max-width: 205px;
  font-size: 11px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tl-icon-btn {
  width: 26px;
  height: 26px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  transition: background 0.12s, color 0.12s;
}

.tl-icon-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text);
}

.tl-icon-btn:disabled {
  opacity: 0.5;
}

.tl-meta {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 12px 6px 14px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-subtle);
  font-size: 11px;
  color: var(--text-muted);
}

.tl-meta :deep(.branch-switcher) {
  min-width: 0;
  flex-shrink: 1;
}

.tl-meta :deep(.branch-pill) {
  max-width: 140px;
}

.tl-branch {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex-shrink: 1;
}

.tl-branch svg {
  flex-shrink: 0;
}

.tl-branch-name {
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--text-secondary);
  font-weight: 500;
}

.tl-scope {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  height: 22px;
  padding: 2px;
  gap: 1px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--bg);
}

.tl-scope-btn {
  height: 16px;
  padding: 0 7px;
  border-radius: 5px;
  font-size: 10.5px;
  font-weight: 500;
  color: var(--text-muted);
  white-space: nowrap;
  transition: background 0.12s, color 0.12s;
}

.tl-scope-btn:hover:not(.active) {
  color: var(--text);
}

.tl-scope-btn.active {
  background: var(--accent-soft);
  color: var(--accent-strong);
  font-weight: 600;
}

.tl-count {
  margin-left: auto;
  flex-shrink: 0;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.tl-search-wrap {
  flex-shrink: 0;
  padding: 8px 12px 4px;
  background: var(--bg);
}

.tl-search {
  display: flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-subtle);
  transition: border-color 0.12s, background 0.12s;
}

.tl-search:focus-within {
  border-color: var(--accent-border);
  background: var(--bg-content);
}

.tl-search-icon {
  color: var(--text-muted);
  flex-shrink: 0;
}

.tl-search-input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  font-size: 12px;
  color: var(--text);
  padding: 0;
}

.tl-search-input::placeholder {
  color: var(--text-muted);
}

.tl-search-clear {
  width: 18px;
  height: 18px;
  border-radius: 5px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  flex-shrink: 0;
}

.tl-search-clear:hover {
  background: var(--bg-active);
  color: var(--text);
}

.tl-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 4px 0 12px;
}

.tl-state {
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

.tl-state.error {
  color: var(--danger);
}

/* ---- 时间线列表 ---- */

.tl-list {
  display: flex;
  flex-direction: column;
}

.tl-item {
  --tl-dot-top: 18px;
  position: relative;
}

/* 贯穿提交的竖线 */
.tl-item::before {
  content: '';
  position: absolute;
  left: 19px;
  top: 0;
  bottom: 0;
  width: 2px;
  transform: translateX(-50%);
  background: var(--accent-border);
  pointer-events: none;
  z-index: 2;
}

.tl-item.first::before {
  top: var(--tl-dot-top);
}

.tl-item.last::before {
  bottom: calc(100% - var(--tl-dot-top));
}

.tl-item.first.last::before {
  display: none;
}

/* 提交节点圆点 */
.tl-item::after {
  content: '';
  position: absolute;
  left: 19px;
  top: var(--tl-dot-top);
  width: 8px;
  height: 8px;
  border-radius: 50%;
  transform: translate(-50%, -50%);
  background: var(--accent);
  box-shadow: 0 0 0 2px var(--bg);
  pointer-events: none;
  transition: transform 0.12s, box-shadow 0.12s, background 0.12s;
  z-index: 3;
}

.tl-item.head::after {
  width: 9px;
  height: 9px;
}

.tl-item.expanded::after {
  width: 10px;
  height: 10px;
  background: var(--bg);
  border: 2px solid var(--accent);
  box-shadow: 0 0 0 2px var(--bg), 0 0 0 4px var(--accent-soft);
}

.tl-item:hover::after {
  transform: translate(-50%, -50%) scale(1.15);
}

.tl-commit {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 9px 10px 9px 38px;
  text-align: left;
  color: var(--text);
  transition: background 0.1s;
}

.tl-commit:hover {
  background: var(--bg-hover);
}

.tl-item.expanded > .tl-commit {
  background: var(--bg-subtle);
}

.tl-subject {
  flex: 1;
  min-width: 0;
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--text);
  font-weight: 500;
}

.tl-item.head .tl-subject,
.tl-item.expanded .tl-subject {
  font-weight: 600;
}

.tl-inline-meta {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 55%;
  min-width: 0;
  overflow: hidden;
}

.tl-inline-meta .tl-ref {
  max-width: 92px;
  flex-shrink: 1;
}

.tl-ref {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 17px;
  padding: 0 6px;
  border-radius: 999px;
  border: 1px solid transparent;
  font-size: 10.5px;
  font-weight: 600;
  line-height: 1;
  max-width: 150px;
  min-width: 0;
}

.tl-ref svg {
  flex-shrink: 0;
}

.tl-ref.viewable {
  cursor: pointer;
  transition: filter 0.12s, opacity 0.12s;
}

.tl-ref.viewable:hover {
  filter: brightness(0.95);
  text-decoration: underline;
}

.tl-ref.viewing {
  box-shadow: inset 0 0 0 1px currentColor;
}

.tl-ref-name {
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tl-ref-head,
.tl-ref-branch {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: var(--accent-strong);
}

.tl-ref-remote {
  background: var(--bg-subtle);
  border-color: var(--border);
  color: var(--text-muted);
}

.tl-ref-tag {
  background: var(--warning-soft);
  border-color: var(--warning-border);
  color: var(--warning-text);
}

.tl-merge {
  display: inline-flex;
  align-items: center;
  color: var(--text-muted);
  flex-shrink: 0;
}

.tl-chev {
  flex-shrink: 0;
  color: var(--text-faint);
}

/* ---- 展开的提交内容 ---- */

.tl-expand {
  padding: 2px 12px 10px 38px;
  background: var(--bg-subtle);
}

.tl-commit-body {
  margin: 0 0 8px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-content);
  font-size: 11.5px;
  line-height: 1.55;
  color: var(--text-secondary);
  white-space: pre-wrap;
  word-break: break-word;
}

.tl-expand-head {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 24px;
  margin-bottom: 2px;
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--text-muted);
  user-select: none;
}

.tl-expand-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 16px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--bg-active);
  color: var(--text-secondary);
  font-size: 10px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.tl-expand-stats {
  margin: 2px 0 6px;
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--text-secondary);
}

.tl-stat-add {
  color: var(--success);
  font-weight: 500;
}

.tl-stat-del {
  color: var(--danger);
  font-weight: 500;
}

.tl-expand-refresh {
  margin-left: auto;
  width: 22px;
  height: 22px;
  border-radius: 5px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  transition: background 0.1s, color 0.1s;
}

.tl-expand-refresh:hover:not(:disabled) {
  background: var(--bg-active);
  color: var(--text);
}

.tl-expand-refresh:disabled {
  opacity: 0.55;
}

.tl-expand-state {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 2px;
  font-size: 11.5px;
  color: var(--text-muted);
}

.tl-expand-state.error {
  color: var(--danger);
  flex-wrap: wrap;
}

.tl-retry {
  height: 22px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--border-strong);
  background: var(--bg-content);
  color: var(--text-secondary);
  font-size: 11px;
}

.tl-retry:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.tl-file {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 6px;
  height: 27px;
  padding: 0 6px;
  margin-left: -6px;
  border-radius: 6px;
  text-align: left;
  color: var(--text-secondary);
  font-size: 12px;
  transition: background 0.1s;
}

.tl-file:hover {
  background: var(--bg-hover);
}

.tl-file-icon {
  flex-shrink: 0;
  color: var(--text-muted);
}

.tl-file-name {
  flex-shrink: 0;
  max-width: 55%;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-weight: 500;
  color: var(--text);
}

.tl-file-dir {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--text-muted);
}

.tl-file-badge {
  flex-shrink: 0;
  margin-left: auto;
  width: 15px;
  text-align: center;
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 700;
  line-height: 1;
}

.tl-file-name.modified,
.tl-file-name.renamed,
.tl-diff-name.modified,
.tl-diff-name.renamed {
  color: var(--git-modified);
}

.tl-file-name.added,
.tl-file-name.untracked,
.tl-diff-name.added,
.tl-diff-name.untracked {
  color: var(--success);
}

.tl-file-name.deleted,
.tl-diff-name.deleted {
  color: var(--git-deleted);
  text-decoration: line-through;
  text-decoration-thickness: 1px;
}

.tl-file-name.conflicted,
.tl-diff-name.conflicted {
  color: var(--danger);
}

.tl-file-badge.added,
.tl-file-badge.untracked,
.tl-diff-badge.added,
.tl-diff-badge.untracked {
  color: var(--success);
}

.tl-file-badge.modified,
.tl-file-badge.renamed,
.tl-diff-badge.modified,
.tl-diff-badge.renamed {
  color: var(--git-modified);
}

.tl-file-badge.deleted,
.tl-diff-badge.deleted {
  color: var(--git-deleted);
}

.tl-file-badge.conflicted,
.tl-diff-badge.conflicted {
  color: var(--danger);
}

.tl-more {
  display: flex;
  justify-content: center;
  padding: 10px 12px 2px;
}

.tl-more-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 28px;
  padding: 0 16px;
  border-radius: 8px;
  border: 1px solid var(--border-strong);
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 500;
  transition: background 0.12s, color 0.12s, border-color 0.12s, opacity 0.12s;
}

.tl-more-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  border-color: var(--border-hover);
  color: var(--text);
}

.tl-more-btn:disabled {
  cursor: default;
  opacity: 0.6;
}

/* ---- 提交悬停详情卡片 ---- */

.tl-hover {
  position: fixed;
  z-index: 1200;
  width: 372px;
  max-width: calc(100vw - 16px);
  max-height: calc(100vh - 16px);
  overflow-y: auto;
  padding: 12px 14px 10px;
  border-radius: 12px;
  border: 1px solid var(--border-strong);
  background: var(--bg-elevated);
  box-shadow: var(--shadow-pop);
  color: var(--text);
  font-size: 12px;
  text-align: left;
}

.tl-hover-top {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 12px;
  color: var(--text-muted);
}

.tl-hover-avatar {
  width: 20px;
  height: 20px;
  border-radius: 5px;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--accent-soft);
  color: var(--accent-strong);
  font-size: 10.5px;
  font-weight: 700;
  line-height: 1;
}

.tl-hover-author {
  min-width: 0;
  max-width: 116px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--accent-strong);
  font-weight: 600;
}

.tl-hover-dot {
  flex-shrink: 0;
  color: var(--text-faint);
}

.tl-hover-time {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  color: var(--text-secondary);
}

.tl-hover-time svg {
  color: var(--text-muted);
}

.tl-hover-date {
  flex-shrink: 0;
  white-space: nowrap;
  color: var(--text-muted);
  font-size: 11px;
}

.tl-hover-subject {
  margin-top: 8px;
  font-size: 12.5px;
  line-height: 1.5;
  font-weight: 600;
  color: var(--text);
  word-break: break-word;
}

.tl-hover-body {
  margin-top: 6px;
  font-size: 11.5px;
  line-height: 1.55;
  color: var(--text-secondary);
  white-space: pre-wrap;
  word-break: break-word;
  display: -webkit-box;
  -webkit-line-clamp: 4;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.tl-hover-stats {
  margin-top: 10px;
  padding-top: 9px;
  border-top: 1px solid var(--border);
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-secondary);
}

.tl-hover-refs {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 8px;
}

.tl-hover-refs .tl-ref {
  height: 20px;
  padding: 0 8px;
  font-size: 11px;
}

.tl-hover-refs .tl-ref-head {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--on-accent);
}

.tl-hover-refs .tl-ref-branch {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: var(--accent-strong);
}

.tl-hover-refs .tl-ref-remote {
  background: var(--skill-soft);
  border-color: var(--skill-border);
  color: var(--skill-strong);
}

.tl-hover-refs .tl-ref-tag {
  background: var(--warning-soft);
  border-color: var(--warning-border);
  color: var(--warning-text);
}

.tl-hover-footer {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 10px;
  padding-top: 8px;
  border-top: 1px solid var(--border);
  font-size: 11px;
  color: var(--text-muted);
}

.tl-hover-sha {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--accent-strong);
}

.tl-hover-copy {
  width: 22px;
  height: 22px;
  border-radius: 5px;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  transition: background 0.1s, color 0.1s;
}

.tl-hover-copy:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.tl-hover-sep {
  flex-shrink: 0;
  color: var(--border-strong);
}

.tl-hover-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  height: 22px;
  padding: 0 5px;
  border-radius: 5px;
  color: var(--accent-strong);
  font-size: 11.5px;
  font-weight: 500;
  transition: background 0.1s;
}

.tl-hover-link span {
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tl-hover-link:hover {
  background: var(--accent-soft);
}

/* ---- 提交内文件 diff ---- */

.tl-diff-bar {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-content);
}

.tl-diff-title {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  line-height: 1.3;
}

.tl-diff-name {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tl-diff-dir {
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tl-diff-badge {
  flex-shrink: 0;
  width: 15px;
  text-align: center;
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 700;
  line-height: 1;
}

.tl-diff-sub {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 7px 12px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-subtle);
  font-size: 11px;
  color: var(--text-muted);
}

.tl-diff-subject {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  color: var(--text-secondary);
  font-weight: 500;
}

.tl-diff-subject > span:last-child {
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tl-diff-sha {
  flex-shrink: 0;
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--accent-strong);
}

.tl-diff-submeta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 5px;
  min-width: 0;
}

.tl-diff-note {
  color: var(--accent-strong);
}

.tl-diff-trunc {
  color: var(--warning-text);
}

.tl-diff-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  background: var(--bg-content);
}

.tl-diff-scroll {
  min-width: max-content;
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.55;
}

.diff-hunk {
  padding: 5px 12px;
  margin-top: 2px;
  color: var(--text-muted);
  background: var(--bg-subtle);
  border-top: 1px solid var(--border);
  border-bottom: 1px solid var(--border);
  font-size: 11px;
  user-select: none;
  white-space: pre;
}

.diff-line {
  display: flex;
  align-items: stretch;
  white-space: pre;
  color: var(--text);
}

.diff-line.add {
  background: var(--hl-addition-bg);
  color: var(--hl-addition-text);
}

.diff-line.del {
  background: var(--hl-deletion-bg);
  color: var(--hl-deletion-text);
}

.diff-ln {
  flex-shrink: 0;
  width: 36px;
  padding: 0 6px 0 4px;
  text-align: right;
  color: var(--text-faint);
  user-select: none;
  font-variant-numeric: tabular-nums;
  border-right: 1px solid var(--border);
}

.diff-line.add .diff-ln,
.diff-line.del .diff-ln {
  color: inherit;
  opacity: 0.55;
}

.diff-sign {
  flex-shrink: 0;
  width: 14px;
  text-align: center;
  user-select: none;
  opacity: 0.75;
}

.diff-text {
  flex: 1;
  padding-right: 16px;
}

.spin {
  animation: tl-spin 1s linear infinite;
}

@keyframes tl-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
