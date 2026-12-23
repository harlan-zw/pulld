<script setup lang="ts">
import { headerLinks, repositoryUrl } from '~/site'

const open = ref(false)
const header = useTemplateRef<HTMLElement>('header')
const menuButton = useTemplateRef<HTMLButtonElement>('menuButton')
onClickOutside(header, () => open.value = false)

function closeWithKeyboard() {
  if (!open.value)
    return
  open.value = false
  menuButton.value?.focus()
}
const route = useRoute()
watch(() => route.fullPath, () => open.value = false)
</script>

<template>
  <header ref="header" class="relative z-20" @keydown.esc="closeWithKeyboard">
    <div class="pulld-wrap flex w-full items-center justify-between gap-4 pt-4 pb-1.5">
      <NuxtLink
        to="/"
        class="inline-flex items-center gap-2.5 min-h-11 font-extrabold text-[19px] tracking-[-0.04em] text-ink"
        aria-label="Pulldemon home"
      >
        <PulldemonMark :size="26" />
        <span>Pulldemon</span>
      </NuxtLink>

      <div class="flex items-center gap-2 md:gap-6">
        <nav class="hidden md:flex items-center gap-6 font-semibold text-ink/75" aria-label="Primary">
          <NuxtLink v-for="link in headerLinks" :key="link.to" :to="link.to" class="min-h-11 inline-flex items-center hover:text-ink">
            {{ link.label }}
          </NuxtLink>
        </nav>
        <a :href="repositoryUrl" class="pulld-pill-quiet">
          <UIcon name="i-simple-icons-github" class="size-4" aria-hidden="true" />
          <span class="max-[379px]:sr-only">GitHub</span>
        </a>
        <button
          ref="menuButton"
          type="button"
          class="pulld-pill-quiet md:hidden"
          aria-controls="site-menu"
          :aria-expanded="open"
          @click="open = !open"
        >
          {{ open ? 'Close' : 'Menu' }}
        </button>
      </div>
    </div>
    <nav
      v-show="open"
      id="site-menu"
      class="md:hidden absolute inset-x-0 top-full border-y border-ink/15 bg-chalk-card shadow-lg"
      aria-label="Menu"
    >
      <NuxtLink
        v-for="link in headerLinks"
        :key="link.to"
        :to="link.to"
        class="pulld-wrap flex min-h-13 items-center border-b border-ink/10 text-lg font-bold last:border-0"
        @click="open = false"
      >
        {{ link.label }}
      </NuxtLink>
    </nav>
  </header>
</template>
