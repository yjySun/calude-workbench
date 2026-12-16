<script setup lang="ts">
withDefaults(defineProps<{ size?: number }>(), { size: 14 })
</script>

<template>
  <svg
    :width="size"
    :height="size"
    viewBox="44 25 233 249"
    fill="currentColor"
    aria-hidden="true"
    class="discard-icon"
  >
    <path
      transform="translate(0 300) scale(1 -1)"
      d="M75 253V181L134 241Q149 255 168.5 260.0Q188 265 207.0 260.0Q226 255 240.5 240.5Q255 226 260.0 207.0Q265 188 260.0 168.5Q255 149 241 134L146 40Q144 38 140.0 38.0Q136 38 133.0 40.5Q130 43 130.0 47.0Q130 51 133 54L227 148Q244 164 244.0 187.5Q244 211 227.5 227.5Q211 244 187.5 244.0Q164 244 148 227L89 169H159Q163 169 166.0 166.0Q169 163 169.0 159.0Q169 155 166.0 152.5Q163 150 159 150H68Q63 150 59.5 153.5Q56 157 56 161V253Q56 257 59.0 260.0Q62 263 66.0 263.0Q70 263 72.5 260.0Q75 257 75 253Z"
    />
  </svg>
</template>

<style scoped>
.discard-icon {
  display: block;
  flex-shrink: 0;
}
</style>
