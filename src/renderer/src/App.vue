<script setup lang="ts">
import { onMounted } from 'vue'
import { initApp, state } from './store'
import Sidebar from './components/Sidebar.vue'
import ChatView from './components/ChatView.vue'
import PermissionDialog from './components/PermissionDialog.vue'

onMounted(() => {
  void initApp()
})
</script>

<template>
  <div class="app-shell">
    <Sidebar />
    <main class="main-pane">
      <ChatView />
    </main>
    <PermissionDialog v-if="state.permissions.length > 0" :request="state.permissions[0]" />
    <Transition name="toast">
      <div v-if="state.toast" class="toast">{{ state.toast }}</div>
    </Transition>
  </div>
</template>
