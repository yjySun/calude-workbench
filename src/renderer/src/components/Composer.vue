<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ArrowUp, ChevronDown, FileText, Folder, LoaderCircle, Mic, Square, X } from 'lucide-vue-next'
import type {
  FileAttachment,
  ImageAttachment,
  PermissionMode,
  SlashCommandInfo,
  SpeechEvent
} from '@shared/types'
import {
  activeRunning,
  activeSession,
  activeWorkspace,
  cancelEditMessage,
  editAndResendMessage,
  loadModels,
  loadSkills,
  loadWorkspaceFiles,
  openFilePreview,
  sendMessage,
  setModel,
  setPermissionMode,
  showToast,
  state,
  stopSession
} from '../store'
import ImageViewer from './ImageViewer.vue'
import CommitBar from './CommitBar.vue'

const emit = defineEmits<{ (e: 'sent'): void }>()

const permissionModes: Array<{ value: PermissionMode; label: string; description: string }> = [
  { value: 'default', label: '手动', description: '修改文件或执行大部分命令前都会询问' },
  { value: 'acceptEdits', label: '自动接受编辑', description: '自动接受文件编辑与删除，执行命令前仍会询问' },
  { value: 'plan', label: '计划模式', description: '只探索并给出方案，不修改文件' },
  { value: 'bypassPermissions', label: '完全放行', description: '所有操作都不再询问，谨慎使用' }
]

type SpeechState = 'idle' | 'starting' | 'recording' | 'stopping'

const speechState = ref<SpeechState>('idle')
const modeMenuOpen = ref(false)
const modeMenuRef = ref<HTMLElement | null>(null)
const modelMenuOpen = ref(false)
const modelMenuRef = ref<HTMLElement | null>(null)

const selectedModel = computed(() => activeSession.value?.model || 'default')

const currentModel = computed(
  () =>
    state.models.find((m) => m.value === selectedModel.value) ?? {
      value: selectedModel.value,
      displayName: activeSession.value?.model || '默认模型',
      description: ''
    }
)

function toggleModelMenu(): void {
  modelMenuOpen.value = !modelMenuOpen.value
  if (modelMenuOpen.value) void loadModels()
}

function selectModel(value: string): void {
  modelMenuOpen.value = false
  const next = value === 'default' ? '' : value
  if ((activeSession.value?.model ?? '') !== next) void setModel(next)
}

const currentMode = computed(
  () =>
    permissionModes.find((m) => m.value === activeSession.value?.permissionMode) ??
    permissionModes[permissionModes.length - 1]
)

function selectMode(mode: PermissionMode): void {
  modeMenuOpen.value = false
  if (activeSession.value?.permissionMode !== mode) void setPermissionMode(mode)
}

const textareaRef = ref<HTMLTextAreaElement | null>(null)
const mirrorRef = ref<HTMLElement | null>(null)
const menuRef = ref<HTMLElement | null>(null)
const menuListRef = ref<HTMLElement | null>(null)

const sessionId = computed(() => state.activeSessionId ?? '')
const workspaceId = computed(() => activeWorkspace.value?.id ?? '')

const text = computed<string>({
  get: () => (sessionId.value ? state.drafts[sessionId.value] ?? '' : ''),
  set: (value: string) => {
    if (sessionId.value) state.drafts[sessionId.value] = value
  }
})

const editing = computed(() =>
  state.editingMessage?.sessionId === sessionId.value ? state.editingMessage : null
)

const canSend = computed(
  () =>
    (text.value.trim().length > 0 ||
      attachments.value.length > 0 ||
      fileAttachments.value.length > 0) &&
    speechState.value === 'idle' &&
    !(editing.value && activeRunning.value)
)

const MAX_ATTACHMENTS = 8
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
const MAX_FILE_BYTES = 50 * 1024 * 1024
const IMAGE_TYPE_MAP: Record<string, string> = {
  'image/png': 'image/png',
  'image/jpeg': 'image/jpeg',
  'image/jpg': 'image/jpeg',
  'image/gif': 'image/gif',
  'image/webp': 'image/webp'
}
const IMAGE_EXT_MAP: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp'
}

const attachments = ref<ImageAttachment[]>([])
const fileAttachments = ref<FileAttachment[]>([])
const previewSrc = ref('')

/** 进入编辑前输入框里的附件快照，取消编辑时恢复 */
let editSnapshot: { images: ImageAttachment[]; files: FileAttachment[] } | null = null

function cancelEdit(): void {
  cancelEditMessage()
  if (editSnapshot) {
    attachments.value = editSnapshot.images
    fileAttachments.value = editSnapshot.files
    editSnapshot = null
  }
  void nextTick(() => {
    resize()
    textareaRef.value?.focus()
  })
}

/** 当前会话已发送的用户消息文本，作为输入框的 ↑↓ 历史记录 */
const inputHistory = computed<string[]>(() => {
  const id = sessionId.value
  if (!id) return []
  const out: string[] = []
  for (const msg of state.messages[id] ?? []) {
    if (msg.role !== 'user') continue
    const value = msg.blocks
      .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
    if (value.trim().length > 0) out.push(value)
  }
  return out
})

/** -1 表示未在翻阅历史，正在编辑当前输入内容 */
const historyIndex = ref(-1)
/** 翻阅历史带出的完整技能 / 文件路径不再弹出补全提示，直到用户重新输入 */
const suppressSuggestion = ref(false)
/** 进入历史翻阅前输入框里的草稿，翻回最新后再按 ↓ 恢复 */
const historyDraft = ref('')

function exitHistoryMode(): void {
  historyIndex.value = -1
  historyDraft.value = ''
}

function setTextFromHistory(value: string): void {
  text.value = value
  mirrorText.value = value
  suppressSuggestion.value = historyIndex.value >= 0
  void nextTick(() => {
    resize()
    const el = textareaRef.value
    if (el) {
      el.focus()
      const end = el.value.length
      el.setSelectionRange(end, end)
    }
  })
}

/** 返回 true 表示按键已被历史翻阅接管 */
function handleHistoryKey(event: KeyboardEvent): boolean {
  // 编辑已发送消息时保持正常的光标移动
  if (editing.value) return false
  const list = inputHistory.value
  if (event.key === 'ArrowUp') {
    if (historyIndex.value >= 0) {
      if (historyIndex.value > 0) {
        historyIndex.value -= 1
        setTextFromHistory(list[historyIndex.value])
      }
      return true
    }
    if (list.length === 0) return false
    const el = textareaRef.value
    const value = text.value
    const start = el ? el.selectionStart ?? value.length : value.length
    const end = el ? el.selectionEnd ?? value.length : value.length
    // 光标不在第一行时交给输入框正常移动光标
    if (start !== end || value.slice(0, start).includes('\n')) return false
    historyDraft.value = value
    historyIndex.value = list.length - 1
    setTextFromHistory(list[historyIndex.value])
    return true
  }
  if (event.key === 'ArrowDown') {
    if (historyIndex.value < 0) return false
    if (historyIndex.value < list.length - 1) {
      historyIndex.value += 1
      setTextFromHistory(list[historyIndex.value])
    } else {
      const draft = historyDraft.value
      exitHistoryMode()
      setTextFromHistory(draft)
    }
    return true
  }
  return false
}

function attachmentCount(): number {
  return attachments.value.length + fileAttachments.value.length
}

function formatFileSize(bytes: number | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`
}

function fileBasename(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/')
  const name = normalized.slice(normalized.lastIndexOf('/') + 1)
  return name || normalized || '文件'
}

function getLocalFilePath(file: File): string {
  try {
    return window.api.getPathForFile(file) || ''
  } catch {
    return ''
  }
}

function resolveImageType(file: File, itemType?: string): string | null {
  for (const candidate of [itemType, file.type]) {
    const mapped = IMAGE_TYPE_MAP[(candidate || '').toLowerCase()]
    if (mapped) return mapped
  }
  const ext = /\.([a-zA-Z0-9]+)$/.exec(file.name || '')?.[1]?.toLowerCase()
  return ext ? IMAGE_EXT_MAP[ext] ?? null : null
}

function addFileAttachment(input: { name?: string; path: string; size?: number }): void {
  if (!input.path) return
  if (fileAttachments.value.some((file) => file.path === input.path)) {
    showToast('该文件已在附件中')
    return
  }
  fileAttachments.value.push({
    id: `file-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name: input.name || fileBasename(input.path),
    path: input.path,
    size: input.size && input.size > 0 ? input.size : undefined
  })
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'))
    reader.readAsDataURL(file)
  })
}

async function addImageFile(file: File, mediaType: string, sessionAtPaste: string): Promise<void> {
  if (file.size > MAX_IMAGE_BYTES) {
    const localPath = getLocalFilePath(file)
    if (localPath) {
      addFileAttachment({ name: file.name || fileBasename(localPath), path: localPath, size: file.size })
      showToast('图片超过 5MB，已作为本地文件附加')
    } else {
      showToast('单张图片不能超过 5MB')
    }
    return
  }
  try {
    const raw = await readFileAsDataUrl(file)
    const dataUrl = raw.replace(/^data:[^;]*;/, `data:${mediaType};`)
    // 读取期间可能已切换会话或已移除，避免串会话
    if (!sessionId.value || sessionId.value !== sessionAtPaste) return
    attachments.value.push({
      id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      mediaType,
      dataUrl,
      name: file.name || undefined
    })
  } catch (err) {
    showToast(err instanceof Error ? err.message : '读取图片失败')
  }
}

async function addGenericFile(file: File, sessionAtPaste: string): Promise<void> {
  // 优先直接引用本地路径（不复制内容，支持任意大小与二进制文件）
  const localPath = getLocalFilePath(file)
  if (localPath) {
    addFileAttachment({ name: file.name || fileBasename(localPath), path: localPath, size: file.size })
    return
  }
  // 剪贴板只提供了文件数据（无本地路径）时，保存到应用数据目录后再引用
  if (file.size > MAX_FILE_BYTES) {
    showToast(`单个文件不能超过 ${formatFileSize(MAX_FILE_BYTES)}`)
    return
  }
  try {
    const buffer = await file.arrayBuffer()
    if (!sessionId.value || sessionId.value !== sessionAtPaste) return
    const imported = await window.api.importPastedFile(file.name || 'file', new Uint8Array(buffer))
    if (!sessionId.value || sessionId.value !== sessionAtPaste) return
    addFileAttachment({ name: imported.name, path: imported.path, size: imported.size })
  } catch (err) {
    showToast(err instanceof Error ? `保存文件失败：${err.message}` : '保存文件失败')
  }
}

async function addPastedFiles(files: Array<{ file: File; type?: string }>): Promise<void> {
  if (files.length === 0) return
  const sessionAtPaste = sessionId.value
  if (!sessionAtPaste) return
  for (const { file, type } of files) {
    if (attachmentCount() >= MAX_ATTACHMENTS) {
      showToast(`最多只能添加 ${MAX_ATTACHMENTS} 个附件`)
      break
    }
    const imageType = resolveImageType(file, type)
    if (imageType) await addImageFile(file, imageType, sessionAtPaste)
    else await addGenericFile(file, sessionAtPaste)
  }
}

function collectPastedFiles(clipboardData: DataTransfer): Array<{ file: File; type?: string }> {
  const result: Array<{ file: File; type?: string }> = []
  const seen = new Set<string>()
  const add = (file: File | null, type?: string): void => {
    if (!file) return
    const key = `${file.name}|${file.size}|${file.lastModified}|${file.type || type || ''}`
    if (seen.has(key)) return
    seen.add(key)
    result.push({ file, type: type || file.type })
  }
  if (clipboardData.files && clipboardData.files.length > 0) {
    for (const file of Array.from(clipboardData.files)) add(file)
  }
  if (clipboardData.items) {
    for (const item of Array.from(clipboardData.items)) {
      if (item.kind === 'file') add(item.getAsFile(), item.type)
    }
  }
  return result
}

function fileUrlToLocalPath(url: string): string {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'file:') return ''
    let pathname = decodeURIComponent(parsed.pathname)
    if (parsed.host && parsed.host !== 'localhost') return `//${parsed.host}${pathname}`
    if (/^\/[a-zA-Z]:\//.test(pathname)) pathname = pathname.slice(1)
    return pathname
  } catch {
    return ''
  }
}

/** 某些平台复制文件时只提供 text/uri-list（file:// 链接），作为 files 为空时的兜底 */
function parseFileUrlList(raw: string): string[] {
  const paths: string[] = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#') || !trimmed.startsWith('file://')) continue
    const localPath = fileUrlToLocalPath(trimmed)
    if (localPath && !paths.includes(localPath)) paths.push(localPath)
  }
  return paths
}

/** 从 Finder / 资源管理器复制文件时，剪贴板里的文字通常只是文件名或路径，无需再插入输入框 */
function isFileMetaText(plainText: string, files: File[]): boolean {
  const lines = plainText
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean)
  if (lines.length === 0) return false
  const meta = new Set<string>()
  for (const file of files) {
    if (file.name) meta.add(file.name)
    const localPath = getLocalFilePath(file)
    if (localPath) {
      meta.add(localPath)
      const url = `file://${localPath}`
      meta.add(url)
      try {
        meta.add(decodeURI(url))
      } catch {
        // 忽略非法 URI
      }
    }
  }
  return lines.every((line) => meta.has(line))
}

function insertTextAtCaret(insert: string): void {
  const el = textareaRef.value
  const value = text.value
  const start = el ? el.selectionStart ?? value.length : value.length
  const end = el ? el.selectionEnd ?? start : value.length
  const next = value.slice(0, start) + insert + value.slice(end)
  if (historyIndex.value >= 0) exitHistoryMode()
  suppressSuggestion.value = false
  text.value = next
  mirrorText.value = next
  const pos = start + insert.length
  void nextTick(() => {
    if (el) {
      el.focus()
      el.setSelectionRange(pos, pos)
    }
    caret.value = pos
    resize()
  })
}

function onPaste(event: ClipboardEvent): void {
  if (speechState.value !== 'idle') return
  const clipboardData = event.clipboardData
  if (!clipboardData) return
  const files = collectPastedFiles(clipboardData)
  if (files.length === 0) {
    const uriPaths = parseFileUrlList(clipboardData.getData('text/uri-list') || '')
    if (uriPaths.length === 0) return
    event.preventDefault()
    for (const localPath of uriPaths) {
      if (attachmentCount() >= MAX_ATTACHMENTS) {
        showToast(`最多只能添加 ${MAX_ATTACHMENTS} 个附件`)
        break
      }
      addFileAttachment({ path: localPath })
    }
    return
  }
  event.preventDefault()
  // 图文混排内容时把文字一并插入输入框；纯文件复制带来的文件名/路径不插入
  const plainText = clipboardData.getData('text/plain')
  if (plainText && !isFileMetaText(plainText, files.map(({ file }) => file))) {
    insertTextAtCaret(plainText)
  }
  void addPastedFiles(files)
}

function removeAttachment(id: string): void {
  attachments.value = attachments.value.filter((img) => img.id !== id)
}

function removeFileAttachment(id: string): void {
  fileAttachments.value = fileAttachments.value.filter((file) => file.id !== id)
}

function previewPastedFile(file: FileAttachment): void {
  if (!workspaceId.value) return
  void openFilePreview(workspaceId.value, file.path)
}

const caret = ref(0)

function syncCaret(): void {
  const el = textareaRef.value
  if (!el) return
  caret.value = el.selectionStart ?? 0
}

/** 镜像层使用的文本（输入法组词期间也能实时显示） */
const mirrorText = ref('')

function syncScroll(): void {
  const el = textareaRef.value
  const mirror = mirrorRef.value
  if (el && mirror) mirror.scrollTop = el.scrollTop
}

function onInput(event: Event): void {
  const el = event.target as HTMLTextAreaElement
  mirrorText.value = el.value
  suppressSuggestion.value = false
  if (historyIndex.value >= 0) exitHistoryMode()
  syncCaret()
  void nextTick(resize)
}

interface TextSegment {
  text: string
  kind: 'file' | 'skill' | null
}

const fileSet = computed<Set<string>>(
  () => new Set(workspaceId.value ? state.files[workspaceId.value] ?? [] : [])
)

const allSkills = computed<SlashCommandInfo[]>(() =>
  workspaceId.value ? state.skills[workspaceId.value] ?? [] : []
)

/** 所有技能/命令的名称与别名（小写），用于镜像层高亮已选中的 /技能名 */
const skillNameSet = computed<Set<string>>(() => {
  const names = new Set<string>()
  for (const cmd of allSkills.value) {
    names.add(cmd.name.toLowerCase())
    for (const alias of cmd.aliases ?? []) names.add(alias.toLowerCase())
  }
  return names
})

/** 把文本按 @文件路径 与 /技能名 拆成片段，用于镜像层高亮已引用的文件和已选中的技能 */
const mentionSegments = computed<TextSegment[]>(() => {
  const value = mirrorText.value
  if (!value) return []
  const files = fileSet.value
  const skills = skillNameSet.value
  if (files.size === 0 && skills.size === 0) return [{ text: value, kind: null }]
  const segments: TextSegment[] = []
  const regex =
    /(?:^|\s)(@[^\s]+)|(?:^|[\s"'(\[{<]|[^\x00-\x7F])(\/[^\s/]+)/g
  let lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = regex.exec(value)) !== null) {
    const fileToken = match[1]
    const slashToken = match[2]
    const token = fileToken ?? slashToken
    let matched = false
    if (fileToken) matched = files.has(fileToken.slice(1))
    else if (slashToken) matched = skills.has(slashToken.slice(1).toLowerCase())
    if (!token || !matched) continue
    const tokenStart = match.index + match[0].length - token.length
    if (tokenStart > lastIndex) {
      segments.push({ text: value.slice(lastIndex, tokenStart), kind: null })
    }
    segments.push({ text: token, kind: fileToken ? 'file' : 'skill' })
    lastIndex = tokenStart + token.length
  }
  if (lastIndex < value.length) {
    segments.push({ text: value.slice(lastIndex), kind: null })
  }
  return segments
})

interface SlashTrigger {
  /** `/` 在文本中的起始位置 */
  start: number
  /** 触发词结束位置（当前光标） */
  end: number
  /** `/` 之后已输入的内容 */
  query: string
}

/** 光标处正在输入的 `/xxx` 触发词（支持在文本任意位置、任意行触发） */
const slashTrigger = computed<SlashTrigger | null>(() => {
  const value = text.value
  const pos = Math.min(Math.max(caret.value, 0), value.length)
  const before = value.slice(0, pos)
  // `/` 需位于开头、空白、非 ASCII 字符（中文等）或左括弧/引号之后，避免误触发 URL、路径等
  const match = /(?:^|[\s"'(\[{<]|[^\x00-\x7F])\/([^\s/]*)$/.exec(before)
  if (!match) return null
  const start = pos - match[1].length - 1
  return { start, end: pos, query: match[1] }
})

const slashQuery = computed<string | null>(() => slashTrigger.value?.query ?? null)

interface FileTrigger {
  /** `@` 在文本中的起始位置 */
  start: number
  /** 触发词结束位置（当前光标） */
  end: number
  /** `@` 之后已输入的内容 */
  query: string
}

/** 光标处正在输入的 `@xxx` 触发词 */
const fileTrigger = computed<FileTrigger | null>(() => {
  const value = text.value
  const pos = Math.min(Math.max(caret.value, 0), value.length)
  const before = value.slice(0, pos)
  const match = /(?:^|\s)@([^\s@]*)$/.exec(before)
  if (!match) return null
  const start = pos - match[1].length - 1
  return { start, end: pos, query: match[1] }
})

const fileQuery = computed<string | null>(() => fileTrigger.value?.query ?? null)

const dismissedQuery = ref<string | null>(null)
const dismissedFileQuery = ref<string | null>(null)
const activeIndex = ref(0)

const showSlash = computed(
  () =>
    !suppressSuggestion.value &&
    slashQuery.value !== null &&
    dismissedQuery.value !== slashQuery.value
)
const showFiles = computed(
  () =>
    !suppressSuggestion.value &&
    !showSlash.value &&
    fileTrigger.value !== null &&
    dismissedFileQuery.value !== fileTrigger.value.query
)
const menuOpen = computed(
  () => speechState.value === 'idle' && (showSlash.value || showFiles.value)
)

const loadingSkills = computed(
  () => workspaceId.value ? Boolean(state.skillsLoading[workspaceId.value]) : false
)

const filteredSkills = computed<SlashCommandInfo[]>(() => {
  const raw = slashQuery.value ?? ''
  const q = raw.trim().toLowerCase()
  const list = allSkills.value
  if (!q) return list
  const scored: Array<{ cmd: SlashCommandInfo; rank: number }> = []
  for (const cmd of list) {
    const name = cmd.name.toLowerCase()
    const aliases = cmd.aliases?.map((a) => a.toLowerCase()) ?? []
    let rank = -1
    if (name === q) rank = 0
    else if (name.startsWith(q)) rank = 1
    else if (aliases.some((a) => a === q)) rank = 2
    else if (aliases.some((a) => a.startsWith(q))) rank = 3
    else if (name.includes(q)) rank = 4
    else if (aliases.some((a) => a.includes(q))) rank = 5
    else if (cmd.description.toLowerCase().includes(q)) rank = 6
    if (rank >= 0) scored.push({ cmd, rank })
  }
  scored.sort(
    (a, b) =>
      a.rank - b.rank ||
      Number(Boolean(a.cmd.builtin)) - Number(Boolean(b.cmd.builtin)) ||
      a.cmd.name.localeCompare(b.cmd.name)
  )
  return scored.map((s) => s.cmd)
})

const FILE_MATCH_LIMIT = 200

/** 文件列表里以 `/` 结尾的条目表示文件夹 */
function isDirectory(path: string): boolean {
  return path.endsWith('/')
}

const allFiles = computed<string[]>(() =>
  workspaceId.value ? state.files[workspaceId.value] ?? [] : []
)
const loadingFiles = computed(
  () => workspaceId.value ? Boolean(state.filesLoading[workspaceId.value]) : false
)

const filteredFiles = computed<string[]>(() => {
  const q = (fileTrigger.value?.query ?? '').trim().toLowerCase()
  const list = allFiles.value
  if (!q) {
    const dirs = list.filter(isDirectory)
    const files = list.filter((p) => !isDirectory(p))
    return [...dirs, ...files].slice(0, FILE_MATCH_LIMIT)
  }
  const scored: Array<{ path: string; rank: number; dir: boolean }> = []
  for (const p of list) {
    const dir = isDirectory(p)
    const lower = (dir ? p.slice(0, -1) : p).toLowerCase()
    const base = lower.slice(lower.lastIndexOf('/') + 1)
    let rank = -1
    if (base === q) rank = 0
    else if (base.startsWith(q)) rank = 1
    else if (lower.startsWith(q)) rank = 2
    else if (base.includes(q)) rank = 3
    else if (lower.includes(q)) rank = 4
    if (rank >= 0) scored.push({ path: p, rank, dir })
  }
  scored.sort(
    (a, b) =>
      a.rank - b.rank ||
      Number(b.dir) - Number(a.dir) ||
      a.path.length - b.path.length ||
      a.path.localeCompare(b.path)
  )
  return scored.slice(0, FILE_MATCH_LIMIT).map((s) => s.path)
})

const menuCount = computed(() => {
  if (showSlash.value) return filteredSkills.value.length
  if (showFiles.value) return filteredFiles.value.length
  return 0
})

function sourceLabel(cmd: SlashCommandInfo): string {
  if (cmd.source) {
    const map: Record<string, string> = {
      user: '用户',
      project: '项目',
      plugin: '插件',
      local: '本地'
    }
    return map[cmd.source.toLowerCase()] ?? cmd.source
  }
  return cmd.builtin ? '内置' : '技能'
}

const MAX_INPUT_HEIGHT = 220

function resize(): void {
  const el = textareaRef.value
  if (!el) return
  el.style.height = 'auto'
  el.style.height = `${Math.min(el.scrollHeight, MAX_INPUT_HEIGHT)}px`
  // 仅在内容超出最大高度时才显示滚动条，避免空输入框出现滚动条
  el.style.overflowY = el.scrollHeight > MAX_INPUT_HEIGHT ? 'auto' : 'hidden'
  syncScroll()
}

function chooseSkill(cmd: SlashCommandInfo): void {
  const trigger = slashTrigger.value
  if (!trigger) return
  const insert = `/${cmd.name} `
  const value = text.value
  text.value = value.slice(0, trigger.start) + insert + value.slice(trigger.end)
  dismissedQuery.value = null
  const nextPos = trigger.start + insert.length
  caret.value = nextPos
  void nextTick(() => {
    const el = textareaRef.value
    if (el) {
      el.focus()
      el.setSelectionRange(nextPos, nextPos)
    }
    resize()
  })
}

function chooseFile(path: string): void {
  const trigger = fileTrigger.value
  if (!trigger) return
  const insert = `@${path} `
  const value = text.value
  text.value = value.slice(0, trigger.start) + insert + value.slice(trigger.end)
  dismissedFileQuery.value = null
  const nextPos = trigger.start + insert.length
  void nextTick(() => {
    const el = textareaRef.value
    if (el) {
      el.focus()
      el.setSelectionRange(nextPos, nextPos)
    }
    caret.value = nextPos
    resize()
  })
}

function chooseCurrent(): void {
  if (showSlash.value) {
    const current = filteredSkills.value[activeIndex.value]
    if (current) chooseSkill(current)
  } else if (showFiles.value) {
    const current = filteredFiles.value[activeIndex.value]
    if (current) chooseFile(current)
  }
}

function dismissMenu(): void {
  if (showSlash.value) dismissedQuery.value = slashQuery.value
  else if (showFiles.value) dismissedFileQuery.value = fileTrigger.value?.query ?? ''
}

function moveActive(delta: number): void {
  const len = menuCount.value
  if (len === 0) return
  activeIndex.value = (activeIndex.value + delta + len) % len
}

async function submit(): Promise<void> {
  const id = state.activeSessionId
  if (!id || speechState.value !== 'idle') return
  const content = text.value.trim()
  const images = attachments.value.slice()
  const files = fileAttachments.value.slice()
  if (!content && images.length === 0 && files.length === 0) return
  const currentEdit = editing.value
  if (currentEdit && activeRunning.value) {
    showToast('当前对话执行中，完成后可重新发送')
    return
  }
  const ok = currentEdit
    ? await editAndResendMessage(currentEdit.messageId, content, images, files)
    : await sendMessage(content, images, files)
  if (ok) {
    text.value = ''
    attachments.value = []
    fileAttachments.value = []
    exitHistoryMode()
    if (currentEdit) {
      cancelEditMessage(false)
      editSnapshot = null
    }
    emit('sent')
  }
  await nextTick()
  resize()
  textareaRef.value?.focus()
}

let voiceToken = ''
let voiceSessionId = ''
let voicePrefix = ''
let voiceSuffix = ''
let voiceCancelled = false
let voiceStopRequested = false
let voiceHasText = false
let unsubscribeSpeech: (() => void) | null = null

// ---- Windows 录音采集（仅 win32 使用；macOS 走系统语音组件，不经过这里） ----
const WIN_SAMPLE_RATE = 16_000
/** 每累计约 150ms 音频推送一次 IPC */
const WIN_BATCH_SAMPLES = 2_400

interface WinVoiceCapture {
  token: string
  stream: MediaStream
  ctx: AudioContext
  source: MediaStreamAudioSourceNode
  processor: ScriptProcessorNode
  sink: GainNode
  pending: Int16Array[]
  pendingSamples: number
  closed: boolean
}

let winCapture: WinVoiceCapture | null = null

function floatToPcm16(value: number): number {
  const clamped = Math.max(-1, Math.min(1, value))
  return clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767)
}

function resampleToPcm16(input: Float32Array, inputRate: number): Int16Array {
  if (inputRate === WIN_SAMPLE_RATE) {
    const out = new Int16Array(input.length)
    for (let i = 0; i < input.length; i++) out[i] = floatToPcm16(input[i])
    return out
  }
  const ratio = inputRate / WIN_SAMPLE_RATE
  const outLength = Math.floor(input.length / ratio)
  const out = new Int16Array(outLength)
  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio
    const idx = Math.floor(pos)
    const frac = pos - idx
    const a = input[idx] ?? 0
    const b = input[idx + 1] ?? a
    out[i] = floatToPcm16(a + (b - a) * frac)
  }
  return out
}

function flushWinCapture(capture: WinVoiceCapture): void {
  if (capture.pendingSamples === 0) return
  const merged = new Int16Array(capture.pendingSamples)
  let offset = 0
  for (const part of capture.pending) {
    merged.set(part, offset)
    offset += part.length
  }
  capture.pending = []
  capture.pendingSamples = 0
  window.api.sendSpeechAudio(capture.token, new Uint8Array(merged.buffer))
}

function stopWinCapture(sendEnd: boolean): void {
  const capture = winCapture
  if (!capture) return
  winCapture = null
  capture.closed = true
  capture.processor.onaudioprocess = null
  if (sendEnd) flushWinCapture(capture)
  try {
    capture.source.disconnect()
  } catch {
    // 忽略断开失败
  }
  try {
    capture.processor.disconnect()
  } catch {
    // 忽略断开失败
  }
  try {
    capture.sink.disconnect()
  } catch {
    // 忽略断开失败
  }
  for (const track of capture.stream.getTracks()) {
    try {
      track.stop()
    } catch {
      // 忽略停止失败
    }
  }
  void capture.ctx.close().catch(() => {})
  if (sendEnd) window.api.endSpeechAudio(capture.token)
}

async function startWinCapture(token: string): Promise<void> {
  if (window.api.platform !== 'win32') return
  stopWinCapture(false)
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      }
    })
    if (voiceCancelled || speechState.value === 'idle' || voiceToken !== token) {
      for (const track of stream.getTracks()) track.stop()
      return
    }
    const ctx = new AudioContext()
    const source = ctx.createMediaStreamSource(stream)
    const processor = ctx.createScriptProcessor(4096, 1, 1)
    const sink = ctx.createGain()
    sink.gain.value = 0
    const capture: WinVoiceCapture = {
      token,
      stream,
      ctx,
      source,
      processor,
      sink,
      pending: [],
      pendingSamples: 0,
      closed: false
    }
    winCapture = capture
    processor.onaudioprocess = (event) => {
      if (capture.closed) return
      const input = event.inputBuffer.getChannelData(0)
      const pcm = resampleToPcm16(input, ctx.sampleRate)
      if (pcm.length === 0) return
      capture.pending.push(pcm)
      capture.pendingSamples += pcm.length
      if (capture.pendingSamples >= WIN_BATCH_SAMPLES) flushWinCapture(capture)
    }
    source.connect(processor)
    processor.connect(sink)
    sink.connect(ctx.destination)
    if (ctx.state === 'suspended') await ctx.resume()
  } catch {
    if (voiceCancelled) return
    voiceCancelled = true
    speechState.value = 'idle'
    showToast('无法访问麦克风，请检查 Windows 麦克风权限设置')
    void window.api.stopSpeech()
  }
}

function applyVoiceText(transcript: string): void {
  if (speechState.value === 'idle' || sessionId.value !== voiceSessionId) return
  voiceHasText = transcript.length > 0
  const next = voicePrefix + transcript + voiceSuffix
  text.value = next
  mirrorText.value = next
  void nextTick(resize)
}

function finishVoice(finalText: string): void {
  if (voiceCancelled) {
    speechState.value = 'idle'
    return
  }
  const targetSession = voiceSessionId
  const trimmed = finalText.trim()
  if (targetSession && sessionId.value !== targetSession) {
    // 已切走会话：把旧会话草稿还原为录音前内容
    state.drafts[targetSession] = voicePrefix + voiceSuffix
  } else if (targetSession) {
    const next = voicePrefix + trimmed + voiceSuffix
    text.value = next
    mirrorText.value = next
    const pos = voicePrefix.length + trimmed.length
    void nextTick(() => {
      const el = textareaRef.value
      if (el) {
        el.focus()
        el.setSelectionRange(pos, pos)
      }
      caret.value = pos
      resize()
    })
    if (!trimmed && !voiceHasText && !voiceStopRequested) {
      showToast('没有识别到语音内容，请再试一次')
    }
  }
  voiceHasText = trimmed.length > 0
  speechState.value = 'idle'
}

function handleSpeechEvent(event: SpeechEvent): void {
  if (!voiceToken || event.token !== voiceToken) return
  switch (event.type) {
    case 'ready':
      if (!voiceCancelled && speechState.value === 'starting') {
        speechState.value = 'recording'
      }
      break
    case 'partial':
      if (!voiceCancelled) applyVoiceText(event.text)
      break
    case 'final':
      stopWinCapture(false)
      finishVoice(event.text)
      break
    case 'error':
      stopWinCapture(false)
      if (speechState.value !== 'idle') speechState.value = 'idle'
      if (!voiceCancelled) showToast(event.error || '语音识别失败')
      break
    case 'closed':
      stopWinCapture(false)
      if (speechState.value !== 'idle') {
        if (!voiceCancelled) showToast('语音识别已结束')
        speechState.value = 'idle'
      }
      break
  }
}

function cancelVoice(): void {
  if (speechState.value === 'idle') return
  voiceCancelled = true
  if (voiceSessionId && voiceHasText) {
    // 撤销已写入的临时识别结果
    state.drafts[voiceSessionId] = voicePrefix + voiceSuffix
  }
  stopWinCapture(false)
  speechState.value = 'idle'
  void window.api.stopSpeech()
}

async function startVoice(): Promise<void> {
  const targetSession = sessionId.value
  if (!targetSession || speechState.value !== 'idle') return
  const el = textareaRef.value
  const value = text.value
  const start = el ? el.selectionStart ?? value.length : value.length
  const end = el ? el.selectionEnd ?? start : value.length
  voiceSessionId = targetSession
  voicePrefix = value.slice(0, start)
  voiceSuffix = value.slice(end)
  voiceCancelled = false
  voiceStopRequested = false
  voiceHasText = false
  voiceToken = ''
  speechState.value = 'starting'
  textareaRef.value?.focus()
  const res = await window.api.startSpeech()
  if (!res.ok || !res.token) {
    speechState.value = 'idle'
    showToast(res.error || '无法开始语音输入')
    return
  }
  voiceToken = res.token
  if (voiceCancelled) {
    void window.api.stopSpeech()
    return
  }
  if (window.api.platform === 'win32') void startWinCapture(res.token)
}

function stopVoice(): void {
  if (speechState.value === 'recording' || speechState.value === 'starting') {
    voiceStopRequested = true
    speechState.value = 'stopping'
    stopWinCapture(true)
    void window.api.stopSpeech()
  }
}

function toggleVoice(): void {
  if (speechState.value === 'idle') {
    void startVoice()
  } else if (speechState.value === 'recording' || speechState.value === 'starting') {
    stopVoice()
  }
}

async function stop(): Promise<void> {
  await stopSession()
  textareaRef.value?.focus()
}

function onKeydown(event: KeyboardEvent): void {
  // 中文输入法组词中不拦截按键
  if (event.isComposing || event.keyCode === 229) return

  if (speechState.value !== 'idle') {
    if (event.key === 'Escape') {
      event.preventDefault()
      cancelVoice()
    }
    return
  }

  if (menuOpen.value) {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      moveActive(1)
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      moveActive(-1)
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      dismissMenu()
      return
    }
    if (event.key === 'Tab' && !event.shiftKey) {
      event.preventDefault()
      chooseCurrent()
      return
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      chooseCurrent()
      return
    }
  }

  if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
    if (handleHistoryKey(event)) {
      event.preventDefault()
      return
    }
  }

  if (event.key === 'Escape' && editing.value) {
    event.preventDefault()
    cancelEdit()
    return
  }

  if (event.key !== 'Enter') return
  if (event.shiftKey) return
  event.preventDefault()
  void submit()
}

watch(slashQuery, () => {
  activeIndex.value = 0
  if (dismissedQuery.value !== null) dismissedQuery.value = null
})

watch(fileQuery, () => {
  activeIndex.value = 0
  if (dismissedFileQuery.value !== null) dismissedFileQuery.value = null
})

watch([filteredSkills, filteredFiles], () => {
  if (activeIndex.value >= menuCount.value) activeIndex.value = 0
})

watch(activeIndex, async (idx) => {
  await nextTick()
  const el = menuListRef.value?.children[idx] as HTMLElement | undefined
  el?.scrollIntoView({ block: 'nearest' })
})

watch(showSlash, (open) => {
  if (open && workspaceId.value) void loadSkills(workspaceId.value, true)
})

watch(showFiles, (open) => {
  if (open && workspaceId.value) void loadWorkspaceFiles(workspaceId.value, true)
})

watch(
  workspaceId,
  (id) => {
    if (!id) return
    void loadSkills(id)
    void loadWorkspaceFiles(id)
  },
  { immediate: true }
)

watch(
  text,
  (value) => {
    mirrorText.value = value
    void nextTick(resize)
  },
  { immediate: true }
)

watch(
  () => state.editingMessage,
  (edit) => {
    exitHistoryMode()
    if (!edit || edit.sessionId !== sessionId.value) return
    const msg = (state.messages[edit.sessionId] ?? []).find((m) => m.id === edit.messageId)
    if (!msg || msg.role !== 'user') {
      cancelEditMessage(false)
      return
    }
    if (!editSnapshot) {
      editSnapshot = {
        images: attachments.value.slice(),
        files: fileAttachments.value.slice()
      }
    }
    if (speechState.value !== 'idle') cancelVoice()
    attachments.value = (msg.images ?? []).map((img) => ({ ...img }))
    fileAttachments.value = (msg.files ?? []).map((file) => ({ ...file }))
    void nextTick(() => {
      resize()
      const el = textareaRef.value
      if (el) {
        el.focus()
        const end = el.value.length
        el.setSelectionRange(end, end)
      }
    })
  }
)

watch(sessionId, () => {
  cancelVoice()
  if (state.editingMessage) cancelEditMessage()
  exitHistoryMode()
  editSnapshot = null
  attachments.value = []
  fileAttachments.value = []
  previewSrc.value = ''
  void nextTick(() => {
    resize()
    textareaRef.value?.focus()
  })
})

// 点击菜单和输入框之外的地方时关闭提示框
function onDocumentMouseDown(event: MouseEvent): void {
  const target = event.target as Node | null
  if (!target) return
  if (modeMenuOpen.value && !modeMenuRef.value?.contains(target)) {
    modeMenuOpen.value = false
  }
  if (modelMenuOpen.value && !modelMenuRef.value?.contains(target)) {
    modelMenuOpen.value = false
  }
  if (!menuOpen.value) return
  if (menuRef.value?.contains(target)) return
  if (textareaRef.value?.contains(target)) return
  dismissMenu()
}

onMounted(() => {
  document.addEventListener('mousedown', onDocumentMouseDown, true)
  unsubscribeSpeech = window.api.onSpeechEvent(handleSpeechEvent)
  void loadModels()
  resize()
  textareaRef.value?.focus()
})

onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onDocumentMouseDown, true)
  unsubscribeSpeech?.()
  unsubscribeSpeech = null
  cancelVoice()
})
</script>

<template>
  <div class="composer-wrap">
    <CommitBar v-if="activeWorkspace" :workspace-id="activeWorkspace.id" />
    <Transition name="slash-pop">
      <div
        v-if="menuOpen"
        ref="menuRef"
        class="slash-menu"
        role="listbox"
        :aria-label="showSlash ? '技能与命令' : '引用文件或文件夹'"
      >
        <div class="slash-menu-head">
          <span>{{ showSlash ? '技能与命令' : '引用文件或文件夹' }}</span>
          <span v-if="showSlash ? loadingSkills : loadingFiles" class="slash-loading">
            加载中…
          </span>
        </div>
        <div v-if="showSlash && filteredSkills.length > 0" ref="menuListRef" class="slash-list">
          <button
            v-for="(cmd, idx) in filteredSkills"
            :key="cmd.name"
            type="button"
            class="slash-item"
            :class="{ active: idx === activeIndex }"
            role="option"
            :aria-selected="idx === activeIndex"
            :title="cmd.description"
            @mousedown.prevent
            @mouseenter="activeIndex = idx"
            @click="chooseSkill(cmd)"
          >
            <span class="slash-item-main">
              <span class="slash-name">/{{ cmd.name }}</span>
              <span v-if="cmd.argumentHint" class="slash-args">{{ cmd.argumentHint }}</span>
              <span class="slash-desc">{{ cmd.description || '暂无描述' }}</span>
              <span class="slash-source">{{ sourceLabel(cmd) }}</span>
            </span>
          </button>
        </div>
        <div
          v-else-if="showFiles && filteredFiles.length > 0"
          ref="menuListRef"
          class="slash-list"
        >
          <button
            v-for="(path, idx) in filteredFiles"
            :key="path"
            type="button"
            class="slash-item"
            :class="{ active: idx === activeIndex }"
            role="option"
            :aria-selected="idx === activeIndex"
            :title="isDirectory(path) ? `文件夹 ${path}` : path"
            @mousedown.prevent
            @mouseenter="activeIndex = idx"
            @click="chooseFile(path)"
          >
            <span class="slash-item-main">
              <Folder v-if="isDirectory(path)" :size="13" class="file-icon" />
              <span
                class="slash-name file-name"
                :class="{ 'dir-name': isDirectory(path) }"
              >@{{ path }}</span>
              <span v-if="isDirectory(path)" class="slash-source">文件夹</span>
            </span>
          </button>
        </div>
        <div v-else class="slash-empty">
          <template v-if="showSlash">
            {{ loadingSkills ? '正在加载技能…' : '没有匹配的技能' }}
          </template>
          <template v-else>
            {{ loadingFiles ? '正在加载文件…' : '没有匹配的文件或文件夹' }}
          </template>
        </div>
        <div class="slash-menu-foot">↑↓ 选择 · Tab / Enter 确认 · Esc 关闭</div>
      </div>
    </Transition>
    <div class="composer" :class="{ focused: false, editing: Boolean(editing) }">
      <div v-if="editing" class="edit-banner">
        <span class="edit-banner-text">正在编辑已发送的消息，发送后将从此处重新回答</span>
        <button type="button" class="edit-banner-cancel" title="取消编辑 (Esc)" @click="cancelEdit">
          <X :size="12" />
          <span>取消</span>
        </button>
      </div>
      <div v-if="attachments.length > 0 || fileAttachments.length > 0" class="attachment-row">
        <div v-for="img in attachments" :key="img.id" class="attachment-item">
          <button
            type="button"
            class="attachment-thumb"
            title="点击预览图片"
            @click="previewSrc = img.dataUrl"
          >
            <img :src="img.dataUrl" :alt="img.name || '图片'" />
          </button>
          <button
            type="button"
            class="attachment-remove"
            title="移除图片"
            @click="removeAttachment(img.id)"
          >
            <X :size="12" />
          </button>
        </div>
        <div v-for="file in fileAttachments" :key="file.id" class="file-chip" :title="file.path">
          <button
            type="button"
            class="file-chip-main"
            :title="`点击预览 ${file.path}`"
            @click="previewPastedFile(file)"
          >
            <FileText :size="14" class="file-chip-icon" />
            <span class="file-chip-name">{{ file.name }}</span>
          </button>
          <span v-if="file.size" class="file-chip-size">{{ formatFileSize(file.size) }}</span>
          <button
            type="button"
            class="file-chip-remove"
            title="移除文件"
            @click="removeFileAttachment(file.id)"
          >
            <X :size="12" />
          </button>
        </div>
      </div>
      <div class="composer-input-wrap">
        <div ref="mirrorRef" class="composer-mirror" aria-hidden="true"><span v-for="(seg, idx) in mentionSegments" :key="idx" class="mirror-seg" :class="{ 'mention-token': seg.kind === 'file', 'skill-token': seg.kind === 'skill' }">{{ seg.text }}</span><span>&#8203;</span></div>
        <textarea
          ref="textareaRef"
          v-model="text"
          class="composer-input"
          rows="1"
          placeholder="输入消息，让 Claude 在工作区中执行任务…（/ 选择技能，@ 引用文件或文件夹，可粘贴图片或文件）"
          spellcheck="false"
          :readonly="speechState !== 'idle'"
          @input="onInput"
          @paste="onPaste"
          @scroll="syncScroll"
          @mousedown="exitHistoryMode"
          @click="syncCaret"
          @keyup="syncCaret"
          @select="syncCaret"
          @keydown="onKeydown"
        ></textarea>
      </div>
      <div class="composer-toolbar">
        <div class="toolbar-left">
          <div ref="modelMenuRef" class="mode-wrap" title="切换模型（对后续消息生效）">
            <button
              type="button"
              class="toolbar-select mode-trigger"
              :aria-expanded="modelMenuOpen"
              @click="toggleModelMenu"
            >
              <span class="model-trigger-label">{{ currentModel.displayName }}</span>
              <ChevronDown :size="13" class="mode-chevron" :class="{ open: modelMenuOpen }" />
            </button>
            <Transition name="mode-pop">
              <div
                v-if="modelMenuOpen"
                class="mode-menu model-menu-left"
                role="listbox"
                aria-label="选择模型"
              >
                <button
                  v-for="m in state.models"
                  :key="m.value"
                  type="button"
                  class="mode-item"
                  :class="{ active: m.value === selectedModel }"
                  role="option"
                  :aria-selected="m.value === selectedModel"
                  @click="selectModel(m.value)"
                >
                  <span class="mode-item-label">{{ m.displayName }}</span>
                  <span class="mode-item-desc">{{ m.description }}</span>
                </button>
                <div v-if="state.models.length === 0" class="model-empty">
                  {{ state.modelsLoading ? '正在加载模型…' : '没有可用的模型' }}
                </div>
              </div>
            </Transition>
          </div>
        </div>
        <div class="toolbar-right">
          <div ref="modeMenuRef" class="mode-wrap" title="工具调用权限模式">
            <button
              type="button"
              class="toolbar-select mode-trigger"
              :class="{ danger: currentMode.value === 'bypassPermissions' }"
              :aria-expanded="modeMenuOpen"
              @click="modeMenuOpen = !modeMenuOpen"
            >
              <span>{{ currentMode.label }}</span>
              <ChevronDown :size="13" class="mode-chevron" :class="{ open: modeMenuOpen }" />
            </button>
            <Transition name="mode-pop">
              <div
                v-if="modeMenuOpen"
                class="mode-menu"
                role="listbox"
                aria-label="工具调用权限模式"
              >
                <button
                  v-for="mode in permissionModes"
                  :key="mode.value"
                  type="button"
                  class="mode-item"
                  :class="{
                    active: mode.value === activeSession?.permissionMode,
                    danger: mode.value === 'bypassPermissions'
                  }"
                  role="option"
                  :aria-selected="mode.value === activeSession?.permissionMode"
                  @click="selectMode(mode.value)"
                >
                  <span class="mode-item-label">{{ mode.label }}</span>
                  <span class="mode-item-desc">{{ mode.description }}</span>
                </button>
              </div>
            </Transition>
          </div>
          <div class="composer-actions">
            <button
              class="action-btn mic"
              :class="{ recording: speechState === 'recording' }"
              :disabled="speechState === 'stopping' || !state.activeSessionId"
              :title="
                speechState === 'recording'
                  ? '结束录音'
                  : speechState === 'starting'
                    ? '正在启动语音识别…'
                    : speechState === 'stopping'
                      ? '正在完成转写…'
                      : '语音输入（边说边转写）'
              "
              @click="toggleVoice"
            >
              <LoaderCircle
                v-if="speechState === 'starting' || speechState === 'stopping'"
                :size="16"
                class="mic-spin"
              />
              <Mic v-else :size="16" />
            </button>
            <button
              v-if="activeRunning"
              class="action-btn stop"
              title="停止当前任务"
              @click="stop"
            >
              <Square :size="14" fill="currentColor" />
            </button>
            <button
              class="action-btn send"
              :disabled="!canSend"
              :title="
                editing
                  ? '保存并重新发送 (Enter)'
                  : activeRunning
                    ? '发送并打断当前任务，立即执行新指令 (Enter)'
                    : '发送 (Enter)'
              "
              @click="submit"
            >
              <ArrowUp :size="16" />
            </button>
          </div>
        </div>
      </div>
    </div>
    <div class="composer-footer">
      <span class="hint">
        <template v-if="speechState === 'starting'">正在启动语音识别…</template>
        <template v-else-if="speechState === 'recording'">
          正在录音并实时转写，再次点击麦克风结束 · Esc 取消
        </template>
        <template v-else-if="speechState === 'stopping'">正在完成转写…</template>
        <template v-else-if="editing">
          编辑完成后按 Enter 重新发送 · Esc 取消编辑 · 可继续修改图片与文件附件
        </template>
        <template v-else-if="activeRunning">
          运行中发送新指令将立即打断当前任务并按新指令执行 · 点击停止按钮仅中断
        </template>
        <template v-else>Enter 发送 · Shift+Enter 换行 · ↑↓ 翻阅历史输入 · / 技能 · @ 文件/文件夹 · 可粘贴图片/文件</template>
      </span>
      <span v-if="activeWorkspace" class="cwd" :title="activeWorkspace.path">
        <Folder :size="12" />
        <span class="cwd-path">{{ activeWorkspace.path }}</span>
      </span>
    </div>
    <ImageViewer v-if="previewSrc" :src="previewSrc" @close="previewSrc = ''" />
  </div>
</template>

<style scoped>
.composer-wrap {
  position: relative;
  flex-shrink: 0;
  padding: 6px 24px 14px;
}

.slash-menu {
  position: absolute;
  left: 50%;
  bottom: calc(100% - 2px);
  transform: translateX(-50%);
  width: min(880px, calc(100% - 48px));
  z-index: 40;
  display: flex;
  flex-direction: column;
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  border-radius: 14px;
  box-shadow: var(--shadow-pop);
  overflow: hidden;
}

.slash-menu-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 10px 4px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--text-muted);
}

.slash-loading {
  font-weight: 400;
}

.slash-list {
  max-height: 240px;
  overflow-y: auto;
  padding: 2px 5px 5px;
}

.slash-item {
  width: 100%;
  display: block;
  padding: 5px 9px;
  border-radius: 8px;
  text-align: left;
  color: var(--text);
  transition: background 0.1s ease;
}

.slash-item + .slash-item {
  margin-top: 1px;
}

.slash-item.active {
  background: var(--accent-soft);
}

.slash-item-main {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.slash-name {
  font-family: var(--font-mono);
  font-size: 12.5px;
  font-weight: 600;
  color: var(--accent-strong);
  flex-shrink: 0;
}

.slash-name.file-name {
  flex: 1;
  min-width: 0;
  font-weight: 500;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.slash-name.file-name.dir-name {
  color: var(--accent-strong);
}

.file-icon {
  flex-shrink: 0;
  color: var(--text-muted);
}

.slash-args {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 160px;
  flex-shrink: 1;
  min-width: 0;
}

.slash-source {
  flex-shrink: 0;
  font-size: 10px;
  line-height: 1;
  padding: 2px 5px;
  border-radius: 999px;
  background: var(--bg-subtle);
  border: 1px solid var(--border);
  color: var(--text-muted);
}

.slash-desc {
  flex: 1;
  min-width: 0;
  font-size: 12px;
  line-height: 1.45;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.slash-empty {
  padding: 12px 10px 14px;
  text-align: center;
  font-size: 12px;
  color: var(--text-muted);
}

.slash-menu-foot {
  padding: 5px 10px;
  border-top: 1px solid var(--border);
  font-size: 10.5px;
  color: var(--text-faint);
  background: var(--bg-subtle);
}

.slash-pop-enter-active,
.slash-pop-leave-active {
  transition: opacity 0.12s ease, transform 0.12s ease;
}

.slash-pop-enter-from,
.slash-pop-leave-to {
  opacity: 0;
  transform: translateX(-50%) translateY(4px);
}

.composer {
  max-width: 880px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 10px 8px 16px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  border-radius: 16px;
  box-shadow: var(--shadow-composer);
  transition: border-color 0.15s ease;
}

.composer:focus-within {
  border-color: var(--accent-ring);
}

.composer.editing {
  border-color: var(--accent-border);
}

.edit-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 2px 4px 4px 6px;
  font-size: 11.5px;
  color: var(--accent-strong);
}

.edit-banner-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.edit-banner-cancel {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex-shrink: 0;
  padding: 2px 7px;
  border-radius: 6px;
  color: var(--text-muted);
  font-size: 11px;
  transition: background 0.12s, color 0.12s;
}

.edit-banner-cancel:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.attachment-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 2px 2px 4px 6px;
}

.file-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  max-width: 280px;
  height: 38px;
  padding: 0 4px 0 4px;
  border: 1px solid var(--border-strong);
  border-radius: 10px;
  background: var(--bg-subtle);
  flex-shrink: 0;
}

.file-chip-main {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 4px 6px;
  color: var(--text);
  cursor: pointer;
}

.file-chip-main:hover .file-chip-name {
  color: var(--accent-strong);
}

.file-chip-icon {
  flex-shrink: 0;
  color: var(--text-muted);
}

.file-chip-name {
  font-family: var(--font-mono);
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  transition: color 0.12s;
}

.file-chip-size {
  flex-shrink: 0;
  font-size: 10.5px;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
  padding-right: 2px;
}

.file-chip-remove {
  flex-shrink: 0;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-secondary);
  transition: background 0.12s, color 0.12s;
}

.file-chip-remove:hover {
  background: var(--danger-soft);
  color: var(--danger);
}

.attachment-item {
  position: relative;
  width: 64px;
  height: 64px;
  flex-shrink: 0;
}

.attachment-thumb {
  display: block;
  width: 100%;
  height: 100%;
  padding: 0;
  border-radius: 10px;
  overflow: hidden;
  border: 1px solid var(--border-strong);
  background: var(--bg-subtle);
  cursor: zoom-in;
  transition: border-color 0.12s;
}

.attachment-thumb:hover {
  border-color: var(--accent-border);
}

.attachment-thumb img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.attachment-remove {
  position: absolute;
  top: -6px;
  right: -6px;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  color: var(--text-secondary);
  box-shadow: 0 2px 6px rgba(50, 38, 26, 0.16);
  transition: background 0.12s, color 0.12s;
}

.attachment-remove:hover {
  background: var(--danger-soft);
  border-color: var(--danger-border);
  color: var(--danger);
}

.composer-input-wrap {
  position: relative;
  width: 100%;
  min-width: 0;
}

.composer-mirror,
.composer-input {
  width: 100%;
  min-height: 24px;
  max-height: 220px;
  font-family: inherit;
  font-size: 14px;
  line-height: 1.6;
  letter-spacing: normal;
  padding: 3px 6px;
  border: none;
  white-space: pre-wrap;
  overflow-wrap: break-word;
  word-break: break-word;
  box-sizing: border-box;
}

.composer-mirror {
  position: absolute;
  inset: 0;
  overflow: hidden;
  pointer-events: none;
  user-select: none;
  color: var(--text);
}

.mention-token,
.skill-token {
  border-radius: 5px;
  padding: 1px 4px;
  margin: -1px -4px;
  -webkit-box-decoration-break: clone;
  box-decoration-break: clone;
}

.mention-token {
  background: var(--accent-soft);
  color: var(--accent-strong);
  box-shadow: 0 0 0 1px var(--accent-border);
}

.skill-token {
  background: var(--skill-soft);
  color: var(--skill-strong);
  box-shadow: 0 0 0 1px var(--skill-border);
}

.composer-input {
  position: relative;
  z-index: 1;
  display: block;
  height: auto;
  overflow-y: hidden;
  background: transparent;
  color: transparent;
  -webkit-text-fill-color: transparent;
  caret-color: var(--text);
  resize: none;
  outline: none;
}

.composer-input::placeholder {
  color: var(--text-muted);
  -webkit-text-fill-color: var(--text-muted);
}

.composer-input::selection {
  background: var(--accent-border);
  color: transparent;
  -webkit-text-fill-color: transparent;
}

.composer-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 32px;
}

.toolbar-left,
.toolbar-right {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.select-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
  min-width: 0;
}

.toolbar-select {
  appearance: none;
  -webkit-appearance: none;
  background: transparent;
  border: none;
  border-radius: 8px;
  color: var(--text-muted);
  font-family: inherit;
  font-size: 12px;
  line-height: 1;
  padding: 6px 24px 6px 8px;
  max-width: 100%;
  cursor: pointer;
  outline: none;
  transition: background 0.12s, color 0.12s;
}

.toolbar-select:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.toolbar-select:focus-visible {
  box-shadow: 0 0 0 1px var(--accent-ring);
  color: var(--text);
}

.toolbar-select option {
  background: var(--bg-elevated);
  color: var(--text);
}

.select-chevron {
  position: absolute;
  right: 7px;
  pointer-events: none;
  color: var(--text-muted);
}

.mode-wrap {
  position: relative;
  display: inline-flex;
  min-width: 0;
}

.mode-trigger {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 6px 8px;
}

.mode-trigger.danger {
  color: var(--danger);
}

.mode-chevron {
  color: var(--text-muted);
  transition: transform 0.12s ease;
}

.mode-chevron.open {
  transform: rotate(180deg);
}

.mode-menu {
  position: absolute;
  right: 0;
  bottom: calc(100% + 8px);
  width: 280px;
  z-index: 40;
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 5px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  border-radius: 12px;
  box-shadow: var(--shadow-pop);
}

.mode-item {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  width: 100%;
  padding: 7px 9px;
  border-radius: 8px;
  text-align: left;
  color: var(--text);
  transition: background 0.1s ease;
}

.mode-item:hover,
.mode-item.active {
  background: var(--accent-soft);
}

.mode-item-label {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
}

.model-menu-left {
  left: 0;
  right: auto;
  width: 320px;
}

.model-trigger-label {
  max-width: 200px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.model-empty {
  padding: 10px 9px;
  font-size: 12px;
  text-align: center;
  color: var(--text-muted);
}

.mode-item.danger .mode-item-label {
  color: var(--danger);
}

.mode-item-desc {
  font-size: 11px;
  line-height: 1.45;
  color: var(--text-muted);
}

.mode-pop-enter-active,
.mode-pop-leave-active {
  transition: opacity 0.12s ease, transform 0.12s ease;
}

.mode-pop-enter-from,
.mode-pop-leave-to {
  opacity: 0;
  transform: translateY(4px);
}

.composer-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.action-btn {
  width: 32px;
  height: 32px;
  border-radius: 10px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition: background 0.12s, opacity 0.12s;
}

.action-btn.send {
  background: var(--accent);
  color: var(--on-accent);
}

.action-btn.send:hover:not(:disabled) {
  background: var(--accent-hover);
}

.action-btn.send:disabled {
  background: var(--btn-disabled-bg);
  color: var(--text-muted);
}

.action-btn.stop {
  background: var(--danger-soft);
  border: 1px solid var(--danger-border);
  color: var(--danger);
}

.action-btn.stop:hover {
  background: var(--danger-soft-hover);
}

.action-btn.mic {
  background: transparent;
  color: var(--text-muted);
}

.action-btn.mic:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text);
}

.action-btn.mic:disabled {
  opacity: 0.65;
  cursor: default;
}

.action-btn.mic.recording {
  background: var(--danger-soft);
  border: 1px solid var(--danger-border);
  color: var(--danger);
  animation: mic-pulse 1.2s ease-in-out infinite;
}

.mic-spin {
  animation: mic-spin 0.9s linear infinite;
}

@keyframes mic-pulse {
  0%,
  100% {
    box-shadow: 0 0 0 0 var(--danger-border);
  }
  50% {
    box-shadow: 0 0 0 4px transparent;
  }
}

@keyframes mic-spin {
  to {
    transform: rotate(360deg);
  }
}

.composer-footer {
  max-width: 880px;
  margin: 7px auto 0;
  padding: 0 6px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  font-size: 11px;
  color: var(--text-muted);
  min-width: 0;
}

.hint {
  flex-shrink: 0;
}

.cwd {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}

.cwd svg {
  flex-shrink: 0;
  opacity: 0.8;
}

.cwd-path {
  font-family: var(--font-mono);
  font-size: 10.5px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>
