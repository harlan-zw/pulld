<script setup lang="ts">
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
  <section id="license" ref="section" class="pulld-band-dark">
    <div class="pulld-wrap space-y-8">
      <div class="max-w-2xl space-y-3">
        <h2 class="pulld-section-h2 text-chalk">
          Free under MIT. One optional link.
        </h2>
        <p class="text-base sm:text-lg leading-relaxed text-chalk/75">
          Every review, monitor and dashboard feature ships free. A one-time key removes the promotional link from review summaries.
          The automated review disclosure stays visible.
        </p>
      </div>
      <div class="pulld-instrument grid lg:grid-cols-2 divide-y lg:divide-y-0 lg:divide-x divide-chalk/10">
        <div class="p-6 sm:p-8 space-y-4">
          <div class="flex min-h-11 items-center justify-between gap-4">
            <h3 class="text-xl font-extrabold tracking-tight">Default footer</h3>
            <span class="font-mono text-lg font-bold text-mint">$0</span>
          </div>
          <div class="rounded-xl bg-terminal p-4 font-mono text-sm text-chalk/80">
            <p>
              <a class="inline-flex items-center gap-1.5 align-middle font-sans font-extrabold text-mint hover:underline" href="#first-review">
                <PulldemonMark variant="color" :size="18" /> Pulldemon
              </a>
              · Automated review · <code>http</code> · a person merges
            </p>
          </div>
          <a
            href="https://github.com/harlan-zw/pulld/blob/main/LICENSE.md"
            class="inline-flex items-center min-h-11 font-bold underline underline-offset-4 hover:text-mint"
          >
            Read the MIT license
          </a>
        </div>
        <div class="p-6 sm:p-8 space-y-4">
          <div class="flex min-h-11 flex-wrap items-center justify-between gap-2">
            <h3 class="text-xl font-extrabold tracking-tight">With a one-time key</h3>
            <a
              v-if="data"
              :href="data"
              class="inline-flex items-center min-h-11 px-4 rounded-full bg-mint text-obsidian text-sm font-bold hover:bg-mint-hover"
            >
              Buy for US$49 plus applicable tax
            </a>
            <span v-else-if="status === 'success' || status === 'error'" class="font-mono text-sm font-bold text-hazard">Checkout is unavailable. Try again later.</span>
            <span v-else class="font-mono text-sm font-bold text-chalk/75">US$49 plus applicable tax</span>
          </div>
          <div class="rounded-xl bg-terminal p-4 font-mono text-sm text-chalk/80">
            <p>Automated review · <code>http</code> · a person merges</p>
          </div>
          <p class="text-base text-chalk/75">
            Pulldemon verifies keys offline. Store <code class="font-mono text-sm">PULLD_LICENSE_KEY</code> on the publishing machine or in GitHub Actions secrets.
            Keep it out of source control.
          </p>
        </div>
      </div>
    </div>
  </section>
</template>
