<script setup lang="ts">
import { computed } from 'vue'
import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  Loader2,
  MessageSquare,
  Plus,
  Trash2,
  X
} from 'lucide-vue-next'
import {
  addWorkspace,
  createSession,
  deleteSession,
  removeWorkspace,
  selectSession,
  sessionsOfWorkspace,
  state
} from '../store'
import type { Workspace } from '@shared/types'

const workspaceList = computed(() => state.workspaces)

function isCollapsed(id: string): boolean {
  return state.collapsed[id] === true
}

function toggleCollapse(id: string): void {
  state.collapsed[id] = !isCollapsed(id)
}

async function onAddWorkspace(): Promise<void> {
  await addWorkspace()
}

async function onNewSession(workspaceId: string): Promise<void> {
  try {
    await createSession(workspaceId)
  } catch (err) {
    // createSession 由主进程保证工作区存在
    console.error(err)
  }
}

async function onRemoveWorkspace(workspace: Workspace): Promise<void> {
  const ok = window.confirm(`移除工作区「${workspace.name}」？\n其下的所有对话记录也会一并删除。`)
  if (!ok) return
  await removeWorkspace(workspace.id)
}

async function onDeleteSession(sessionId: string, title: string): Promise<void> {
  const ok = window.confirm(`删除对话「${title}」？\n该对话的本地记录将被删除，且无法恢复。`)
  if (!ok) return
  await deleteSession(sessionId)
}

function shortPath(p: string): string {
  return p.replace(/^\/Users\/[^/]+/, '~')
}
</script>

<template>
  <aside class="sidebar">
    <div class="titlebar-drag">
      <div class="brand">
        <span class="brand-mark">CW</span>
        <span class="brand-name">Claude Workbench</span>
      </div>
    </div>

    <div class="section-label">工作区</div>

    <div class="workspace-scroll">
      <div v-if="workspaceList.length === 0" class="empty-hint">
        还没有工作区。<br />添加一个本地文件夹，开始使用 Claude CLI。
      </div>

      <div v-for="ws in workspaceList" :key="ws.id" class="workspace">
        <div class="workspace-header" :title="ws.path">
          <button class="chevron-btn" @click="toggleCollapse(ws.id)">
            <ChevronDown v-if="!isCollapsed(ws.id)" :size="14" />
            <ChevronRight v-else :size="14" />
          </button>
          <FolderOpen v-if="!isCollapsed(ws.id)" :size="15" class="folder-icon" />
          <Folder v-else :size="15" class="folder-icon" />
          <div class="workspace-info">
            <div class="workspace-name">{{ ws.name }}</div>
            <div class="workspace-path">{{ shortPath(ws.path) }}</div>
          </div>
          <div class="workspace-actions">
            <button class="icon-btn" title="新建对话" @click="onNewSession(ws.id)">
              <Plus :size="15" />
            </button>
            <button class="icon-btn danger" title="移除工作区" @click="onRemoveWorkspace(ws)">
              <Trash2 :size="14" />
            </button>
          </div>
        </div>

        <div v-if="!isCollapsed(ws.id)" class="session-list">
          <div v-if="sessionsOfWorkspace(ws.id).length === 0" class="session-empty">
            暂无对话，点击右上角 + 新建
          </div>
          <div
            v-for="session in sessionsOfWorkspace(ws.id)"
            :key="session.id"
            class="session-item"
            :class="{ active: state.activeSessionId === session.id }"
            @click="selectSession(session.id)"
          >
            <Loader2 v-if="session.running" :size="13" class="spin session-icon" />
            <MessageSquare v-else :size="13" class="session-icon" />
            <span class="session-title">{{ session.title }}</span>
            <button
              class="icon-btn session-delete"
              title="删除对话"
              @click.stop="onDeleteSession(session.id, session.title)"
            >
              <X :size="13" />
            </button>
          </div>
        </div>
      </div>
    </div>

    <div class="sidebar-footer">
      <button class="add-workspace-btn" @click="onAddWorkspace">
        <Plus :size="15" />
        <span>添加工作区</span>
      </button>
      <div class="cli-status" :class="{ missing: !state.claudePath }" :title="state.claudePath ?? '未找到 claude CLI'">
        <span class="status-dot"></span>
        <span v-if="state.claudePath">Claude CLI 就绪</span>
        <span v-else>未找到 claude CLI</span>
      </div>
    </div>
  </aside>
</template>

<style scoped>
.sidebar {
  width: 276px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg-sidebar);
  border-right: 1px solid var(--border);
  min-height: 0;
}

.titlebar-drag {
  height: 48px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  padding: 0 14px 0 82px;
  -webkit-app-region: drag;
  user-select: none;
}

.brand {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.brand-mark {
  width: 22px;
  height: 22px;
  border-radius: 6px;
  background: linear-gradient(135deg, #d97757, #b85c3f);
  color: #fff7f2;
  font-size: 10px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  letter-spacing: 0.02em;
  flex-shrink: 0;
}

.brand-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.section-label {
  padding: 6px 16px 8px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.08em;
  color: var(--text-muted);
  text-transform: uppercase;
  user-select: none;
}

.workspace-scroll {
  flex: 1;
  overflow-y: auto;
  padding: 0 8px 12px;
  min-height: 0;
}

.empty-hint {
  padding: 14px 10px;
  font-size: 12.5px;
  line-height: 1.7;
  color: var(--text-muted);
}

.workspace {
  margin-bottom: 4px;
}

.workspace-header {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 6px 6px 6px 4px;
  border-radius: 8px;
  position: relative;
}

.workspace-header:hover {
  background: var(--bg-hover);
}

.chevron-btn {
  width: 20px;
  height: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  flex-shrink: 0;
  border-radius: 5px;
}

.chevron-btn:hover {
  color: var(--text);
}

.folder-icon {
  color: #c8a27e;
  flex-shrink: 0;
}

.workspace-info {
  flex: 1;
  min-width: 0;
  margin-left: 4px;
}

.workspace-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.workspace-path {
  font-size: 11px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  margin-top: 1px;
}

.workspace-actions {
  display: none;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.workspace-header:hover .workspace-actions {
  display: flex;
}

.icon-btn {
  width: 24px;
  height: 24px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  transition: background 0.12s, color 0.12s;
}

.icon-btn:hover {
  background: rgba(255, 255, 255, 0.09);
  color: var(--text);
}

.icon-btn.danger:hover {
  color: var(--danger);
}

.session-list {
  margin: 2px 0 6px 22px;
  padding-left: 8px;
  border-left: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.session-empty {
  font-size: 11.5px;
  color: var(--text-muted);
  padding: 5px 8px;
}

.session-item {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 6px 6px 6px 8px;
  border-radius: 7px;
  cursor: pointer;
  color: var(--text-secondary);
  font-size: 12.5px;
  min-width: 0;
}

.session-item:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.session-item.active {
  background: var(--accent-soft);
  color: #f1c6b7;
}

.session-icon {
  flex-shrink: 0;
  opacity: 0.8;
}

.session-title {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.session-delete {
  width: 20px;
  height: 20px;
  opacity: 0;
  flex-shrink: 0;
}

.session-item:hover .session-delete {
  opacity: 1;
}

.spin {
  animation: spin 1s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

.sidebar-footer {
  flex-shrink: 0;
  padding: 10px 10px 12px;
  border-top: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.add-workspace-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 34px;
  width: 100%;
  border-radius: 8px;
  border: 1px dashed var(--border-strong);
  color: var(--text-secondary);
  font-size: 12.5px;
  transition: background 0.12s, color 0.12s, border-color 0.12s;
}

.add-workspace-btn:hover {
  background: var(--bg-hover);
  color: var(--text);
  border-color: rgba(255, 255, 255, 0.25);
}

.cli-status {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: var(--text-muted);
  padding: 0 4px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--success);
  flex-shrink: 0;
}

.cli-status.missing {
  color: var(--danger);
}

.cli-status.missing .status-dot {
  background: var(--danger);
}
</style>
