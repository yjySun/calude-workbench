<script setup lang="ts">
import { computed, ref } from 'vue'
import { Check, Monitor, Moon, Sun } from 'lucide-vue-next'
import type { ThemeSource } from '@shared/types'
import { setTheme, state } from '../store'

const open = ref(false)

const options: Array<{ value: ThemeSource; label: string; icon: typeof Sun }> = [
  { value: 'light', label: '浅色', icon: Sun },
  { value: 'dark', label: '深色', icon: Moon },
  { value: 'system', label: '跟随系统', icon: Monitor }
]

const currentIcon = computed(() => {
  if (state.theme === 'system') return Monitor
  return state.theme === 'dark' ? Moon : Sun
})

const currentLabel = computed(() => options.find((o) => o.value === state.theme)?.label ?? '')

function choose(value: ThemeSource): void {
  setTheme(value)
  open.value = false
}

function toggle(): void {
  open.value = !open.value
}
</script>

<template>
  <div class="theme-toggle">
    <button
      class="theme-btn"
      :title="`主题：${currentLabel}`"
      :aria-expanded="open"
      @click="toggle"
    >
      <component :is="currentIcon" :size="13" />
    </button>

    <template v-if="open">
      <div class="theme-backdrop" @click="open = false"></div>
      <div class="theme-menu" role="menu">
        <button
          v-for="opt in options"
          :key="opt.value"
          class="theme-item"
          :class="{ active: state.theme === opt.value }"
          role="menuitemradio"
          :aria-checked="state.theme === opt.value"
          @click="choose(opt.value)"
        >
          <component :is="opt.icon" :size="14" class="theme-item-icon" />
          <span class="theme-item-label">{{ opt.label }}</span>
          <Check v-if="state.theme === opt.value" :size="13" class="theme-item-check" />
        </button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.theme-toggle {
  position: relative;
}

.theme-btn {
  width: 24px;
  height: 24px;
  border-radius: 7px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  transition: background 0.12s, color 0.12s;
}

.theme-btn:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.theme-backdrop {
  position: fixed;
  inset: 0;
  z-index: 40;
}

.theme-menu {
  position: absolute;
  top: 28px;
  right: 0;
  z-index: 41;
  width: 140px;
  padding: 4px;
  border-radius: 10px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  box-shadow: var(--shadow-pop);
}

.theme-item {
  width: 100%;
  height: 27px;
  padding: 0 7px;
  border-radius: 6px;
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  color: var(--text-secondary);
  transition: background 0.12s, color 0.12s;
}

.theme-item:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.theme-item.active {
  color: var(--text);
  font-weight: 500;
}

.theme-item-icon {
  flex-shrink: 0;
  color: var(--text-muted);
}

.theme-item.active .theme-item-icon {
  color: var(--accent);
}

.theme-item-label {
  flex: 1;
  text-align: left;
  white-space: nowrap;
}

.theme-item-check {
  color: var(--accent);
  flex-shrink: 0;
}
</style>
