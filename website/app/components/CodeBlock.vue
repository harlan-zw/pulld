<script setup lang="ts">
import { tokenize } from 'rangi'
import { computed } from 'vue'

const {
  code,
  lang = 'bash',
  inline = false,
} = defineProps<{
  code: string
  lang?: string
  inline?: boolean
}>()

const tokens = computed(() => tokenize(code, { lang }))
</script>

<template>
  <code v-if="inline" class="font-mono"><span
    v-for="(tok, idx) in tokens"
    :key="idx"
    :class="tok.type ? `shj-${tok.type}` : undefined"
  >{{ tok.text }}</span></code>
  <pre v-else class="pulld-term"><code><span
    v-for="(tok, idx) in tokens"
    :key="idx"
    :class="tok.type ? `shj-${tok.type}` : undefined"
  >{{ tok.text }}</span></code></pre>
</template>
