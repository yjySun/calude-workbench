<script setup lang="ts">
import { onBeforeUnmount, onMounted } from 'vue'
import { X } from 'lucide-vue-next'

const props = defineProps<{
  src: string
  alt?: string
}>()

const emit = defineEmits<{ (e: 'close'): void }>()

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    emit('close')
  }
}

onMounted(() => window.addEventListener('keydown', onKeydown, true))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown, true))
</script>

<template>
  <Teleport to="body">
    <div class="image-viewer" role="dialog" aria-modal="true" @click.self="emit('close')">
      <button
        type="button"
        class="image-viewer-close"
        title="关闭 (Esc)"
        @click.stop="emit('close')"
      >
        <X :size="20" />
      </button>
      <img class="image-viewer-img" :src="props.src" :alt="props.alt || '图片预览'" />
    </div>
  </Teleport>
</template>

<style scoped>
.image-viewer {
  position: fixed;
  inset: 0;
  z-index: 150;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 48px;
  background: rgba(20, 16, 12, 0.78);
  backdrop-filter: blur(4px);
  /* 覆盖窗口标题栏拖拽区域，否则右上角按钮点击会被系统拖拽吞掉 */
  -webkit-app-region: no-drag;
  animation: viewer-fade 0.14s ease;
}

.image-viewer-img {
  max-width: 100%;
  max-height: 100%;
  border-radius: 10px;
  box-shadow: 0 24px 70px rgba(0, 0, 0, 0.45);
  object-fit: contain;
  user-select: none;
}

.image-viewer-close {
  position: absolute;
  top: 16px;
  right: 16px;
  z-index: 1;
  width: 36px;
  height: 36px;
  border-radius: 10px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: #f4f1ec;
  background: rgba(255, 255, 255, 0.12);
  -webkit-app-region: no-drag;
  transition: background 0.12s;
}

.image-viewer-close:hover {
  background: rgba(255, 255, 255, 0.22);
}

@keyframes viewer-fade {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}
</style>
