<script setup lang="ts">
const { size = 26, variant = 'mono' } = defineProps<{
  size?: number
  variant?: 'mono' | 'color'
}>()
</script>

<template>
  <img
    v-if="variant === 'color'"
    src="/brand/mark-color.svg"
    :width="size"
    :height="size"
    class="shrink-0 block"
    alt=""
  >
  <svg
    v-else
    xmlns="http://www.w3.org/2000/svg"
    viewBox="0 0 256 256"
    fill="none"
    :width="size"
    :height="size"
    class="shrink-0 block"
    aria-hidden="true"
  >
    <path
      fill="currentColor"
      fill-rule="evenodd"
      d="M 128 8 A 120 120 0 1 1 128 248 A 120 120 0 1 1 128 8 Z M 110 74 C 121 74 131 76 138 81 C 150 73 155 59 151 42 C 173 51 179 76 163 100 C 168 107 170 115 170 124 C 170 140 150 144 150 154 C 150 163 158 168 158 180 C 180 186 202 156 190.2 116.7 C 185.3 116.8 182.1 124.4 180.8 128.8 C 176.5 112.3 179.7 92.3 179.5 78.7 C 189.9 87.6 207.3 98 217.1 111.9 C 212.9 110 205 107.6 201.8 111.3 C 224 148 214 210 153 201 C 148 212 141 217 131 217 C 120 217 118 201 110 201 C 102 201 100 217 89 217 C 73 217 62 203 62 182 C 62 168 70 163 70 154 C 70 144 50 140 50 124 C 50 115 52 107 57 100 C 41 76 47 51 69 42 C 65 59 70 73 82 81 C 89 76 99 74 110 74 Z"
    />
  </svg>
</template>
