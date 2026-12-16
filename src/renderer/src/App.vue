<script setup lang="ts">
import { onMounted } from 'vue'
import { activeWorkspace, initApp, state } from './store'
import Sidebar from './components/Sidebar.vue'
import ChatView from './components/ChatView.vue'
import FilePreviewPanel from './components/FilePreviewPanel.vue'
import SourceControlPanel from './components/SourceControlPanel.vue'
import GitTimelinePanel from './components/GitTimelinePanel.vue'
import PermissionDialog from './components/PermissionDialog.vue'
import ProviderDialog from './components/ProviderDialog.vue'
import TerminalPanel from './components/TerminalPanel.vue'

onMounted(() => {
  void initApp()
})
</script>

<template>
  <div class="app-shell">
    <Sidebar />
    <main class="main-pane">
      <ChatView />
      <TerminalPanel v-if="state.terminalOpen && activeWorkspace" />
    </main>
    <SourceControlPanel
      v-if="state.sourceControlOpen && activeWorkspace"
      :workspace-id="activeWorkspace.id"
    />
    <GitTimelinePanel
      v-if="state.gitTimelineOpen && activeWorkspace"
      :workspace-id="activeWorkspace.id"
    />
    <FilePreviewPanel v-if="state.filePreview" />
    <PermissionDialog v-if="state.permissions.length > 0" :request="state.permissions[0]" />
    <ProviderDialog v-if="state.providerDialogOpen" />
    <Transition name="toast">
      <div v-if="state.toast" class="toast">{{ state.toast }}</div>
    </Transition>
  </div>
</template>
