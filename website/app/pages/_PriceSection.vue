<script setup lang="ts">
import { discordUrl } from '~/site'
import { liveCheckoutUrl } from '../../../relay/src/license-offer'

const section = useTemplateRef<HTMLElement>('section')
const visible = useElementVisibility(section)
const { data, status, execute } = useFetch('https://relay.pulld.dev/license/checkout', {
  server: false,
  immediate: false,
  retry: 0,
  timeout: 7000,
  credentials: 'omit',
  transform: liveCheckoutUrl,
})
whenever(visible, () => execute(), { once: true })
</script>

<template>
  <section id="license" ref="section" class="pulld-band-dark scroll-mt-0" aria-labelledby="license-heading">
    <div class="pulld-wrap space-y-10">
      <div class="max-w-2xl space-y-4">
        <h2 id="license-heading" class="pulld-section-h2">
          Free. Pay once if you want our name off.
        </h2>
        <p class="text-lg text-chalk/75">
          Every feature works without paying, on public and private repos. Your AI provider may charge you for the model.
        </p>
      </div>
      <div class="grid gap-x-16 gap-y-10 md:grid-cols-2">
        <div class="space-y-4 border-t-2 border-chalk pt-5">
          <h3 class="flex items-baseline justify-between gap-4 text-xl font-extrabold tracking-tight">
            Without a key
            <span class="text-3xl">$0</span>
          </h3>
          <p class="text-chalk/75">
            Each review summary links to Pulldemon once.
          </p>
          <a href="https://github.com/harlan-zw/pulld/blob/main/LICENSE.md" class="inline-flex min-h-11 items-center font-bold underline underline-offset-4 hover:text-hazard">
            Read the MIT license
          </a>
        </div>
        <div class="space-y-4 border-t-2 border-hazard pt-5">
          <h3 class="flex items-baseline justify-between gap-4 text-xl font-extrabold tracking-tight">
            With a key
            <span class="text-3xl">US$49 <span class="text-base font-semibold text-chalk/75">once, plus tax</span></span>
          </h3>
          <p class="text-chalk/75">
            Removes our name, logo and link. The line “Automated review” stays.
          </p>
          <div class="flex flex-wrap items-center gap-x-6 gap-y-2">
            <a
              v-if="data"
              :href="data"
              class="inline-flex min-h-11 items-center rounded-full bg-hazard px-5 font-bold text-obsidian hover:bg-chalk"
            >
              Buy a key
            </a>
            <span v-else-if="status === 'success' || status === 'error'" class="font-bold text-hazard">Checkout is unavailable. Try again later.</span>
            <a :href="discordUrl" class="inline-flex min-h-11 items-center font-bold underline underline-offset-4 hover:text-hazard">
              Ask about a key
            </a>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
