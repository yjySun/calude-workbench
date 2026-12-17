<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  FileDiff,
  FileText,
  Folder,
  FolderOpen,
  GitBranch,
  GitCommitHorizontal,
  Loader2,
  Minus,
  Plus,
  RefreshCw,
  Upload,
  X
} from 'lucide-vue-next'
import type { GitChange, GitChanges, GitChangeStatus, GitFileDiff } from '@shared/types'
import DiscardIcon from './DiscardIcon.vue'
import {
  commitWorkspaceChanges,
  discardGitPaths,
  findGitChange,
  loadGitChanges,
  loadGitStatus,
  setSourceControlOpen,
  stageGitPaths,
  state,
  unstageGitPaths
} from '../store'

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

// ---- 文件树 ----

interface FileNode {
  type: 'file'
  name: string
  path: string
  change: GitChange
}

interface DirNode {
  type: 'dir'
  name: string
  path: string
  children: TreeNode[]
}

type TreeNode = FileNode | DirNode

interface MutableDir {
  path: string
  name: string
  dirs: Map<string, MutableDir>
  files: FileNode[]
}

const compareName = (a: string, b: string): number =>
  a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })

function finalizeDir(dir: MutableDir): TreeNode[] {
  const nodes: TreeNode[] = []
  const dirs = [...dir.dirs.values()].sort((a, b) => compareName(a.name, b.name))
  for (const child of dirs) {
    let node = child
    let name = child.name
    // 参考 VS Code 的「紧凑文件夹」：单链目录合并为 a/b/c
    while (node.files.length === 0 && node.dirs.size === 1) {
      const only = [...node.dirs.values()][0]
      name = `${name}/${only.name}`
      node = only
    }
    nodes.push({ type: 'dir', name, path: child.path, children: finalizeDir(node) })
  }
  const files = [...dir.files].sort((a, b) => compareName(a.name, b.name))
  nodes.push(...files)
  return nodes
}

function buildFileTree(items: GitChange[]): TreeNode[] {
  const root: MutableDir = { path: '', name: '', dirs: new Map(), files: [] }
  for (const change of items) {
    const segments = change.path.split('/').filter(Boolean)
    if (segments.length === 0) continue
    let dir = root
    for (let i = 0; i < segments.length - 1; i++) {
      const segment = segments[i]
      let next = dir.dirs.get(segment)
      if (!next) {
        next = {
          path: dir.path ? `${dir.path}/${segment}` : segment,
          name: segment,
          dirs: new Map(),
          files: []
        }
        dir.dirs.set(segment, next)
      }
      dir = next
    }
    dir.files.push({
      type: 'file',
      name: segments[segments.length - 1],
      path: change.path,
      change
    })
  }
  return finalizeDir(root)
}

interface DirRow {
  kind: 'dir'
  key: string
  depth: number
  name: string
  path: string
  collapsed: boolean
}

interface FileRow {
  kind: 'file'
  key: string
  depth: number
  name: string
  path: string
  change: GitChange
}

type TreeRow = DirRow | FileRow

function flattenTree(
  nodes: TreeNode[],
  sectionKey: string,
  depth: number,
  collapsedDirs: Set<string>,
  out: TreeRow[]
): void {
  for (const node of nodes) {
    if (node.type === 'dir') {
      const key = `${sectionKey}:${node.path}`
      const collapsed = collapsedDirs.has(key)
      out.push({
        kind: 'dir',
        key,
        depth,
        name: node.name,
        path: node.path,
        collapsed
      })
      if (!collapsed) flattenTree(node.children, sectionKey, depth + 1, collapsedDirs, out)
    } else {
      out.push({
        kind: 'file',
        key: `${sectionKey}:file:${node.path}`,
        depth,
        name: node.name,
        path: node.path,
        change: node.change
      })
    }
  }
}

// ---- 状态 ----

const changes = computed<GitChanges | undefined>(() => state.gitChanges[props.workspaceId])
const git = computed(() => state.git[props.workspaceId])
const loading = computed<boolean>(() => Boolean(state.gitChangesLoading[props.workspaceId]))
const stagedItems = computed<GitChange[]>(() => changes.value?.staged ?? [])
const unstagedItems = computed<GitChange[]>(() => changes.value?.unstaged ?? [])

const collapsedSections = reactive(new Set<string>())
const collapsedDirs = reactive(new Set<string>())
const busyPaths = reactive(new Set<string>())
const groupBusy = ref<'stage' | 'unstage' | null>(null)
const commitBusy = ref<'commit' | 'push' | null>(null)
interface PendingDiscard {
  paths: string[]
  label: string
  isAll: boolean
}
const pendingDiscard = ref<PendingDiscard | null>(null)

interface SectionView {
  key: 'staged' | 'unstaged'
  title: string
  staged: boolean
  items: GitChange[]
  rows: TreeRow[]
}

const sections = computed<SectionView[]>(() => {
  const build = (
    key: 'staged' | 'unstaged',
    title: string,
    staged: boolean,
    items: GitChange[]
  ): SectionView => {
    const rows: TreeRow[] = []
    if (!collapsedSections.has(key)) {
      flattenTree(buildFileTree(items), key, 0, collapsedDirs, rows)
    }
    return { key, title, staged, items, rows }
  }
  return [
    build('staged', '暂存的更改', true, stagedItems.value),
    build('unstaged', '更改', false, unstagedItems.value)
  ]
})

const visibleSections = computed<SectionView[]>(() =>
  sections.value.filter((section) => section.items.length > 0)
)

const totalCount = computed<number>(() => {
  const paths = new Set<string>()
  for (const item of stagedItems.value) paths.add(item.path)
  for (const item of unstagedItems.value) paths.add(item.path)
  return paths.size
})

const branchLabel = computed<string>(() => {
  const g = git.value
  if (!g?.isGit) return ''
  if (g.current) return g.current
  return g.detachedSha ? `@${g.detachedSha}` : 'detached'
})

const dirty = computed<boolean>(() => Boolean(git.value?.dirty))
const ahead = computed<number>(() => git.value?.ahead ?? 0)
const behind = computed<number>(() => git.value?.behind ?? 0)

const pushTitle = computed<string>(() => {
  if (dirty.value && behind.value > 0) return '暂存全部改动、提交并推送（自动合并远端领先的提交）'
  if (dirty.value) return '暂存全部改动、提交并推送'
  if (ahead.value > 0 && behind.value > 0)
    return `合并远端领先的 ${behind.value} 个提交并推送本地 ${ahead.value} 个提交`
  if (ahead.value > 0) return `推送本地领先的 ${ahead.value} 个提交`
  if (behind.value > 0) return `拉取远端领先的 ${behind.value} 个提交`
  return '没有可提交或推送的改动'
})

function baseName(path: string): string {
  const idx = path.lastIndexOf('/')
  return idx >= 0 ? path.slice(idx + 1) : path
}

function dirName(path: string): string {
  const idx = path.lastIndexOf('/')
  return idx >= 0 ? path.slice(0, idx) : ''
}

function fileTitle(change: GitChange): string {
  const meta = statusMeta(change.status)
  const rename = change.origPath ? `\n由 ${change.origPath} 重命名` : ''
  return `${change.path}\n${meta.label}${rename}\n点击查看差异`
}

/** 重命名文件需要同时操作新旧两个路径，git 才能正确保持重命名状态 */
function changePaths(change: GitChange): string[] {
  return change.origPath && change.origPath !== change.path
    ? [change.path, change.origPath]
    : [change.path]
}

function toggleSection(key: string): void {
  if (collapsedSections.has(key)) collapsedSections.delete(key)
  else collapsedSections.add(key)
}

function toggleDir(sectionKey: string, path: string): void {
  const key = `${sectionKey}:${path}`
  if (collapsedDirs.has(key)) collapsedDirs.delete(key)
  else collapsedDirs.add(key)
}

// ---- diff ----

interface ActiveDiff {
  path: string
  staged: boolean
  change: GitChange
}

const active = ref<ActiveDiff | null>(null)
const diffData = ref<GitFileDiff | null>(null)
const diffLoading = ref(false)
const diffError = ref<string | null>(null)
let diffSeq = 0

function cleanError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '')
}

async function loadDiff(): Promise<void> {
  const cur = active.value
  if (!cur) return
  const seq = ++diffSeq
  diffLoading.value = true
  diffError.value = null
  try {
    const data = await window.api.getGitDiff(props.workspaceId, {
      path: cur.path,
      staged: cur.staged,
      status: cur.change.status,
      origPath: cur.change.origPath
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

function openDiff(change: GitChange, staged: boolean): void {
  active.value = { path: change.path, staged, change }
  diffData.value = null
  diffError.value = null
  void loadDiff()
}

function closeDiff(): void {
  diffSeq++
  active.value = null
  diffData.value = null
  diffLoading.value = false
  diffError.value = null
}

/** 暂存 / 取消暂存 / 放弃之后，让当前 diff 跟随文件所在分组重新定位 */
function syncActive(): void {
  const cur = active.value
  if (!cur) return
  const latest = state.gitChanges[props.workspaceId]
  let found = findGitChange(latest, cur.path, cur.staged)
  if (!found) {
    const moved = findGitChange(latest, cur.path, !cur.staged)
    if (moved) {
      cur.staged = !cur.staged
      found = moved
    }
  }
  if (!found) {
    closeDiff()
    return
  }
  cur.change = found
  void loadDiff()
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

// ---- 操作 ----

async function stageOne(change: GitChange): Promise<void> {
  const path = change.path
  if (busyPaths.has(path)) return
  busyPaths.add(path)
  try {
    const ok = await stageGitPaths(props.workspaceId, changePaths(change))
    if (ok && active.value?.path === path) syncActive()
  } finally {
    busyPaths.delete(path)
  }
}

async function unstageOne(change: GitChange): Promise<void> {
  const path = change.path
  if (busyPaths.has(path)) return
  busyPaths.add(path)
  try {
    const ok = await unstageGitPaths(props.workspaceId, changePaths(change))
    if (ok && active.value?.path === path) syncActive()
  } finally {
    busyPaths.delete(path)
  }
}

async function stageAll(): Promise<void> {
  const paths = [...new Set(unstagedItems.value.flatMap(changePaths))]
  if (paths.length === 0 || groupBusy.value) return
  groupBusy.value = 'stage'
  try {
    await stageGitPaths(props.workspaceId, paths)
  } finally {
    groupBusy.value = null
  }
}

async function unstageAll(): Promise<void> {
  const paths = [...new Set(stagedItems.value.flatMap(changePaths))]
  if (paths.length === 0 || groupBusy.value) return
  groupBusy.value = 'unstage'
  try {
    await unstageGitPaths(props.workspaceId, paths)
  } finally {
    groupBusy.value = null
  }
}

async function toggleStageFromDiff(): Promise<void> {
  const cur = active.value
  if (!cur || busyPaths.has(cur.path)) return
  busyPaths.add(cur.path)
  try {
    const paths = changePaths(cur.change)
    const ok = cur.staged
      ? await unstageGitPaths(props.workspaceId, paths)
      : await stageGitPaths(props.workspaceId, paths)
    if (ok) syncActive()
  } finally {
    busyPaths.delete(cur.path)
  }
}

function askDiscard(path: string): void {
  pendingDiscard.value = { paths: [path], label: baseName(path), isAll: false }
}

function askDiscardAll(): void {
  const paths = unstagedItems.value
    .filter((item) => item.status !== 'conflicted')
    .map((item) => item.path)
  if (paths.length === 0) return
  pendingDiscard.value = {
    paths,
    label: paths.length === 1 ? baseName(paths[0]) : `全部 ${paths.length} 个文件`,
    isAll: paths.length > 1
  }
}

async function confirmDiscard(): Promise<void> {
  const req = pendingDiscard.value
  if (!req) return
  // 取出纯数组再跨 IPC 传递：Vue 的响应式 Proxy 无法被结构化克隆
  const paths = [...req.paths]
  pendingDiscard.value = null
  for (const path of paths) busyPaths.add(path)
  try {
    const ok = await discardGitPaths(props.workspaceId, paths)
    if (ok && active.value && paths.includes(active.value.path)) syncActive()
  } finally {
    for (const path of paths) busyPaths.delete(path)
  }
}

async function runCommit(push: boolean): Promise<void> {
  if (commitBusy.value) return
  commitBusy.value = push ? 'push' : 'commit'
  try {
    const ok = await commitWorkspaceChanges(props.workspaceId, push)
    if (ok) {
      closeDiff()
      await loadGitChanges(props.workspaceId, true)
    }
  } finally {
    commitBusy.value = null
  }
}

// ---- 刷新 / 快捷键 ----

function refreshNow(): void {
  void loadGitChanges(props.workspaceId, true)
  void loadGitStatus(props.workspaceId, true)
}

let pollTimer: ReturnType<typeof setInterval> | null = null

function onKeydown(e: KeyboardEvent): void {
  if (e.key !== 'Escape') return
  if (pendingDiscard.value) {
    pendingDiscard.value = null
    e.stopPropagation()
    return
  }
  if (active.value) {
    closeDiff()
    e.stopPropagation()
  } else {
    setSourceControlOpen(false)
    e.stopPropagation()
  }
}

watch(
  () => props.workspaceId,
  (id) => {
    closeDiff()
    pendingDiscard.value = null
    collapsedDirs.clear()
    if (id) refreshNow()
  }
)

onMounted(() => {
  refreshNow()
  document.addEventListener('keydown', onKeydown, true)
  pollTimer = setInterval(() => {
    if (document.hidden || loading.value) return
    void loadGitChanges(props.workspaceId, true)
  }, 2500)
})

onBeforeUnmount(() => {
  if (pollTimer) clearInterval(pollTimer)
  document.removeEventListener('keydown', onKeydown, true)
  diffSeq++
})
</script>

<template>
  <aside class="sc-panel">
    <header class="sc-header">
      <div class="sc-header-title">
        <FileDiff :size="15" class="sc-header-icon" />
        <span>源代码管理</span>
      </div>
      <div class="sc-header-actions">
        <button
          type="button"
          class="sc-icon-btn"
          title="刷新改动列表"
          :disabled="loading"
          @click="refreshNow"
        >
          <RefreshCw :size="14" :class="{ spin: loading }" />
        </button>
        <button
          type="button"
          class="sc-icon-btn"
          title="关闭 (Esc)"
          @click="setSourceControlOpen(false)"
        >
          <X :size="15" />
        </button>
      </div>
    </header>

    <div class="sc-meta">
      <span class="sc-branch" :title="`当前分支：${branchLabel || '-'}`">
        <GitBranch :size="12" />
        <span class="sc-branch-name">{{ branchLabel || '—' }}</span>
      </span>
      <span class="sc-count">{{
        changes && !changes.isGit
          ? '非 git 仓库'
          : totalCount > 0
            ? `${totalCount} 个更改`
            : '工作区干净'
      }}</span>
    </div>

    <!-- diff 详情 -->
    <template v-if="active">
      <div class="sc-diff-bar">
        <button type="button" class="sc-icon-btn" title="返回改动列表" @click="closeDiff">
          <ArrowLeft :size="14" />
        </button>
        <div class="sc-diff-title">
          <span
            class="sc-diff-name"
            :class="statusMeta(active.change.status).cls"
            :title="
              active.change.origPath
                ? `${active.change.path} ← ${active.change.origPath}`
                : active.path
            "
            >{{ baseName(active.path) }}</span
          >
          <span v-if="dirName(active.path)" class="sc-diff-dir" :title="active.path">{{
            dirName(active.path)
          }}</span>
        </div>
        <span
          class="sc-badge"
          :class="statusMeta(active.change.status).cls"
          :title="statusMeta(active.change.status).label"
          >{{ statusMeta(active.change.status).letter }}</span
        >
        <div class="sc-diff-actions">
          <button
            type="button"
            class="sc-icon-btn"
            :disabled="busyPaths.has(active.path)"
            :title="active.staged ? '取消暂存' : '暂存更改'"
            @click="toggleStageFromDiff"
          >
            <Minus v-if="active.staged" :size="14" />
            <Plus v-else :size="14" />
          </button>
          <button
            v-if="!active.staged && active.change.status !== 'conflicted'"
            type="button"
            class="sc-icon-btn danger"
            title="放弃更改"
            @click="askDiscard(active.path)"
          >
            <DiscardIcon :size="12" />
          </button>
          <button
            type="button"
            class="sc-icon-btn"
            title="重新读取差异"
            :disabled="diffLoading"
            @click="loadDiff"
          >
            <RefreshCw :size="13" :class="{ spin: diffLoading }" />
          </button>
        </div>
      </div>
      <div class="sc-diff-sub">
        <span class="sc-diff-scope">{{ active.staged ? '暂存区（Index）' : '工作区（Working Tree）' }}</span>
        <span v-if="active.change.origPath" class="sc-diff-note">
          由 {{ active.change.origPath }} 重命名
        </span>
        <span v-if="diffData?.truncated" class="sc-diff-trunc">内容过大，已截断显示</span>
      </div>

      <div class="sc-diff-body">
        <div v-if="diffLoading && !diffData" class="sc-state">
          <Loader2 :size="18" class="spin" />
          <span>正在读取差异…</span>
        </div>
        <div v-else-if="diffError" class="sc-state error">
          <FileDiff :size="18" />
          <span>{{ diffError }}</span>
        </div>
        <div v-else-if="diffData?.binary" class="sc-state">
          <FileDiff :size="18" />
          <span>二进制文件，无法显示差异</span>
        </div>
        <div v-else-if="diffData && diffRows.length === 0" class="sc-state">
          <Check :size="18" />
          <span>{{ diffData.note || '没有内容差异' }}</span>
        </div>
        <div v-else class="sc-diff-scroll">
          <template v-for="(row, idx) in diffRows" :key="idx">
            <div v-if="row.kind === 'hunk'" class="diff-hunk">{{ row.text }}</div>
            <div v-else class="diff-line" :class="row.kind">
              <span class="diff-ln">{{ row.oldNo }}</span>
              <span class="diff-ln">{{ row.newNo }}</span>
              <span class="diff-sign">{{ row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' ' }}</span>
              <span class="diff-text">{{ row.text || ' ' }}</span>
            </div>
          </template>
        </div>
      </div>
    </template>

    <!-- 改动文件树 -->
    <template v-else>
      <div class="sc-body">
        <div v-if="loading && !changes" class="sc-state">
          <Loader2 :size="18" class="spin" />
          <span>正在读取改动…</span>
        </div>
        <div v-else-if="changes && !changes.isGit" class="sc-state">
          <FileDiff :size="20" />
          <span>当前工作区不是 git 仓库</span>
        </div>
        <div v-else-if="!changes" class="sc-state">
          <FileDiff :size="20" />
          <span>无法读取改动，请点击右上角刷新重试</span>
        </div>
        <div v-else-if="totalCount === 0" class="sc-state clean">
          <Check :size="20" />
          <span>工作区干净，没有未提交的改动</span>
        </div>

        <template v-else>
          <section v-for="section in visibleSections" :key="section.key" class="sc-section">
            <div class="sc-section-head">
              <button
                type="button"
                class="sc-section-toggle"
                @click="toggleSection(section.key)"
              >
                <ChevronDown v-if="!collapsedSections.has(section.key)" :size="13" />
                <ChevronRight v-else :size="13" />
                <span class="sc-section-title">{{ section.title }}</span>
                <span class="sc-section-count">{{ section.items.length }}</span>
              </button>
              <div class="sc-section-actions">
                <button
                  v-if="!section.staged && section.items.some((i) => i.status !== 'conflicted')"
                  type="button"
                  class="sc-row-action danger"
                  title="放弃所有更改（一键撤销全部未暂存改动）"
                  :disabled="groupBusy !== null"
                  @click="askDiscardAll"
                >
                  <DiscardIcon :size="11" />
                </button>
                <button
                  v-if="!section.staged"
                  type="button"
                  class="sc-row-action"
                  title="暂存所有更改"
                  :disabled="groupBusy !== null"
                  @click="stageAll"
                >
                  <Loader2 v-if="groupBusy === 'stage'" :size="13" class="spin" />
                  <Plus v-else :size="14" />
                </button>
                <button
                  v-else
                  type="button"
                  class="sc-row-action"
                  title="取消暂存所有更改"
                  :disabled="groupBusy !== null"
                  @click="unstageAll"
                >
                  <Loader2 v-if="groupBusy === 'unstage'" :size="13" class="spin" />
                  <Minus v-else :size="14" />
                </button>
              </div>
            </div>

            <div v-if="!collapsedSections.has(section.key)" class="sc-rows">
              <template v-for="row in section.rows" :key="row.key">
                <button
                  v-if="row.kind === 'dir'"
                  type="button"
                  class="sc-row sc-dir-row"
                  :style="{ paddingLeft: `${10 + row.depth * 14}px` }"
                  :title="row.path"
                  @click="toggleDir(section.key, row.path)"
                >
                  <ChevronDown v-if="!row.collapsed" :size="12" class="sc-chev" />
                  <ChevronRight v-else :size="12" class="sc-chev" />
                  <FolderOpen v-if="!row.collapsed" :size="14" class="sc-dir-icon open" />
                  <Folder v-else :size="14" class="sc-dir-icon" />
                  <span class="sc-dir-name">{{ row.name }}</span>
                </button>

                <div
                  v-else
                  class="sc-row sc-file-row"
                  :class="{ busy: busyPaths.has(row.path) }"
                  :style="{ paddingLeft: `${10 + row.depth * 14}px` }"
                >
                  <button
                    type="button"
                    class="sc-file-main"
                    :title="fileTitle(row.change)"
                    @click="openDiff(row.change, section.staged)"
                  >
                    <FileText :size="14" class="sc-file-icon" />
                    <span class="sc-file-name" :class="statusMeta(row.change.status).cls">{{
                      row.name
                    }}</span>
                  </button>
                  <span
                    class="sc-badge"
                    :class="statusMeta(row.change.status).cls"
                    :title="statusMeta(row.change.status).label"
                    >{{ statusMeta(row.change.status).letter }}</span
                  >
                  <div class="sc-row-actions">
                    <button
                      v-if="!section.staged && row.change.status !== 'conflicted'"
                      type="button"
                      class="sc-row-action danger"
                      title="放弃更改"
                      :disabled="busyPaths.has(row.path)"
                      @click="askDiscard(row.path)"
                    >
                      <DiscardIcon :size="11" />
                    </button>
                    <button
                      v-if="!section.staged"
                      type="button"
                      class="sc-row-action"
                      title="暂存该文件"
                      :disabled="busyPaths.has(row.path)"
                      @click="stageOne(row.change)"
                    >
                      <Plus :size="14" />
                    </button>
                    <button
                      v-else
                      type="button"
                      class="sc-row-action"
                      title="取消暂存该文件"
                      :disabled="busyPaths.has(row.path)"
                      @click="unstageOne(row.change)"
                    >
                      <Minus :size="14" />
                    </button>
                  </div>
                </div>
              </template>
            </div>
          </section>
        </template>
      </div>

      <footer v-if="changes?.isGit" class="sc-footer">
        <button
          type="button"
          class="sc-commit-btn"
          :disabled="commitBusy !== null || !dirty"
          title="暂存全部改动并在本地提交（自动生成提交信息）"
          @click="runCommit(false)"
        >
          <Loader2 v-if="commitBusy === 'commit'" :size="13" class="spin" />
          <GitCommitHorizontal v-else :size="13" />
          <span>提交全部改动</span>
        </button>
        <button
          type="button"
          class="sc-commit-btn primary"
          :disabled="commitBusy !== null || (!dirty && ahead === 0 && behind === 0)"
          :title="pushTitle"
          @click="runCommit(true)"
        >
          <Loader2 v-if="commitBusy === 'push'" :size="13" class="spin" />
          <Upload v-else :size="13" />
          <span>提交并推送</span>
        </button>
      </footer>
    </template>

    <div v-if="pendingDiscard" class="sc-confirm-overlay" @click.self="pendingDiscard = null">
      <div class="sc-confirm">
        <div class="sc-confirm-title">放弃更改？</div>
        <p class="sc-confirm-text">
          <template v-if="pendingDiscard.isAll">
            确定放弃
            <strong>全部 {{ pendingDiscard.paths.length }} 个文件</strong>
            的未暂存改动吗？未跟踪的文件会被删除，此操作无法撤销。
          </template>
          <template v-else>
            确定放弃
            <strong :title="pendingDiscard.paths[0]">{{ pendingDiscard.label }}</strong>
            的未暂存改动吗？未跟踪的文件会被删除，此操作无法撤销。
          </template>
        </p>
        <div class="sc-confirm-actions">
          <button type="button" class="sc-confirm-btn" @click="pendingDiscard = null">取消</button>
          <button type="button" class="sc-confirm-btn danger" @click="confirmDiscard">
            放弃更改
          </button>
        </div>
      </div>
    </div>
  </aside>
</template>

<style scoped>
.sc-panel {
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

.sc-header {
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

.sc-header-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  min-width: 0;
}

.sc-header-icon {
  color: var(--text-muted);
  flex-shrink: 0;
}

.sc-header-actions,
.sc-diff-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.sc-icon-btn {
  width: 26px;
  height: 26px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  transition: background 0.12s, color 0.12s;
}

.sc-icon-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text);
}

.sc-icon-btn.danger:hover:not(:disabled) {
  background: var(--danger-soft);
  color: var(--danger);
}

.sc-icon-btn:disabled {
  opacity: 0.5;
}

.sc-meta {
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

.sc-branch {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.sc-branch svg {
  flex-shrink: 0;
}

.sc-branch-name {
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--text-secondary);
  font-weight: 500;
}

.sc-count {
  flex-shrink: 0;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.sc-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 6px 0 12px;
}

.sc-state {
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

.sc-state.clean {
  color: var(--success);
}

.sc-state.error {
  color: var(--danger);
}

.sc-section {
  margin-bottom: 4px;
}

.sc-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 4px 10px 4px 8px;
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--bg);
}

.sc-section-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  height: 24px;
  padding: 0 2px;
  border-radius: 6px;
  color: var(--text-secondary);
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.01em;
}

.sc-section-toggle svg {
  color: var(--text-muted);
  flex-shrink: 0;
}

.sc-section-toggle:hover {
  color: var(--text);
}

.sc-section-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 16px;
  padding: 0 5px;
  margin-left: 2px;
  border-radius: 999px;
  background: var(--bg-active);
  color: var(--text-secondary);
  font-size: 10.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.sc-section-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.sc-rows {
  display: flex;
  flex-direction: column;
}

.sc-row {
  display: flex;
  align-items: center;
  gap: 4px;
  min-height: 26px;
  padding-right: 8px;
  border: none;
  border-radius: 0;
  text-align: left;
  color: var(--text-secondary);
  font-size: 12.5px;
  width: 100%;
}

.sc-dir-row {
  color: var(--text-secondary);
  transition: background 0.1s;
}

.sc-dir-row:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.sc-chev {
  flex-shrink: 0;
  color: var(--text-muted);
}

.sc-dir-icon {
  flex-shrink: 0;
  color: var(--text-muted);
}

.sc-dir-icon.open {
  color: var(--folder);
}

.sc-dir-name {
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-weight: 500;
}

.sc-file-row {
  padding-right: 6px;
  transition: background 0.1s;
}

.sc-file-row:hover {
  background: var(--bg-hover);
}

.sc-file-row.busy {
  opacity: 0.6;
}

.sc-file-main {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  text-align: left;
  color: var(--text);
  font-size: 12.5px;
}

.sc-file-icon {
  flex-shrink: 0;
  color: var(--text-muted);
}

.sc-file-name {
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.sc-file-name.modified,
.sc-file-name.renamed,
.sc-diff-name.modified,
.sc-diff-name.renamed {
  color: var(--git-modified);
}

.sc-file-name.added,
.sc-file-name.untracked,
.sc-diff-name.added,
.sc-diff-name.untracked {
  color: var(--success);
}

.sc-file-name.deleted,
.sc-diff-name.deleted {
  color: var(--git-deleted);
  text-decoration: line-through;
  text-decoration-thickness: 1px;
}

.sc-file-name.conflicted,
.sc-diff-name.conflicted {
  color: var(--danger);
}

.sc-badge {
  flex-shrink: 0;
  width: 15px;
  text-align: center;
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 700;
  line-height: 1;
}

.sc-badge.added,
.sc-badge.untracked {
  color: var(--success);
}

.sc-badge.modified,
.sc-badge.renamed {
  color: var(--git-modified);
}

.sc-badge.deleted {
  color: var(--git-deleted);
}

.sc-badge.conflicted {
  color: var(--danger);
}

.sc-row-actions {
  display: inline-flex;
  align-items: center;
  gap: 1px;
  flex-shrink: 0;
}

.sc-row-action {
  width: 22px;
  height: 22px;
  border-radius: 5px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  transition: background 0.1s, color 0.1s;
}

.sc-row-action:hover:not(:disabled) {
  background: var(--bg-active);
  color: var(--text);
}

.sc-row-action.danger:hover:not(:disabled) {
  background: var(--danger-soft);
  color: var(--danger);
}

.sc-row-action:disabled {
  opacity: 0.45;
}

.sc-footer {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 10px 12px;
  border-top: 1px solid var(--border);
  background: var(--bg-content);
}

.sc-commit-btn {
  flex: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 30px;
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

.sc-commit-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  border-color: var(--border-hover);
  color: var(--text);
}

.sc-commit-btn.primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--on-accent);
}

.sc-commit-btn.primary:hover:not(:disabled) {
  background: var(--accent-hover);
  border-color: var(--accent-hover);
  color: var(--on-accent);
}

.sc-commit-btn:disabled {
  cursor: default;
  opacity: 0.5;
}

/* ---- diff 视图 ---- */

.sc-diff-bar {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-content);
}

.sc-diff-title {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  line-height: 1.3;
}

.sc-diff-name {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.sc-diff-dir {
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.sc-diff-sub {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 5px 12px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-subtle);
  font-size: 11px;
  color: var(--text-muted);
}

.sc-diff-scope {
  font-weight: 500;
  color: var(--text-secondary);
}

.sc-diff-note {
  color: var(--accent-strong);
}

.sc-diff-trunc {
  color: var(--warning-text);
}

.sc-diff-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  background: var(--bg-content);
}

.sc-diff-scroll {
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

/* ---- 放弃更改确认 ---- */

.sc-confirm-overlay {
  position: absolute;
  inset: 0;
  z-index: 10;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: var(--overlay);
}

.sc-confirm {
  width: 100%;
  max-width: 320px;
  padding: 16px;
  border-radius: 12px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  box-shadow: var(--shadow-dialog);
}

.sc-confirm-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text);
  margin-bottom: 8px;
}

.sc-confirm-text {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--text-secondary);
  word-break: break-word;
}

.sc-confirm-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 14px;
}

.sc-confirm-btn {
  height: 28px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid var(--border-strong);
  background: var(--bg-subtle);
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 500;
  transition: background 0.12s, color 0.12s, border-color 0.12s;
}

.sc-confirm-btn:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.sc-confirm-btn.danger {
  background: var(--danger);
  border-color: var(--danger);
  color: #fff;
}

.sc-confirm-btn.danger:hover {
  background: var(--danger-soft-hover);
  color: var(--danger-text);
}

.spin {
  animation: sc-spin 1s linear infinite;
}

@keyframes sc-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
