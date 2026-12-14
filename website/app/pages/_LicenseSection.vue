<script setup lang="ts">
const licenseYaml = `# .pulld.yaml (or export PULLD_LICENSE_KEY=pulld_lic_v1.<payload>.<sig>)
preset: balanced
licenseKey: pulld_lic_v1.<payload>.<sig>`
</script>

<template>
  <section id="license" class="pulld-band-dark">
    <div class="pulld-wrap space-y-10">
      <div class="max-w-2xl space-y-3">
        <h2 class="pulld-section-h2 text-chalk">
          MIT open source. Optional white-label key.
        </h2>
        <p class="text-base sm:text-lg leading-relaxed text-chalk/70">
          Every review, sandbox, execution lane, local UI, and monitor feature ships free under MIT. Buy an offline key only if you want to remove or customize the pull request footer.
        </p>
      </div>

      <div class="pulld-instrument grid lg:grid-cols-2 divide-y lg:divide-y-0 lg:divide-x divide-white/10 bg-panel">
        <!-- Free MIT -->
        <div class="p-6 sm:p-8 flex flex-col justify-between gap-7">
          <div class="space-y-5">
            <div class="flex items-baseline justify-between gap-4 border-b border-white/10 pb-5">
              <div>
                <h3 class="text-xl font-extrabold tracking-tight text-chalk">
                  Free (MIT, forever)
                </h3>
                <p class="text-sm text-chalk/60 mt-1">
                  Run on relay.pulld.dev (Plane 2 E2EE) or your own relay.
                </p>
              </div>
              <span class="font-mono text-2xl font-bold text-mint shrink-0">$0</span>
            </div>

            <ul class="space-y-3 text-[15px] leading-relaxed text-chalk/85">
              <li class="flex items-start gap-2.5">
                <UIcon name="i-lucide-check" class="size-4 text-mint shrink-0 mt-1" aria-hidden="true" />
                <span>Every feature included: public relay with Plane 2 snapshot E2EE, self-hosted relay, local UI, execution lanes, and monitors.</span>
              </li>
              <li class="flex items-start gap-2.5">
                <UIcon name="i-lucide-check" class="size-4 text-mint shrink-0 mt-1" aria-hidden="true" />
                <span>Unlimited repositories, unlimited seats, and unlimited agent providers.</span>
              </li>
              <li class="flex items-start gap-2.5">
                <UIcon name="i-lucide-check" class="size-4 text-mint shrink-0 mt-1" aria-hidden="true" />
                <span>Pull request comments carry one subtle <code class="font-mono text-[13px] text-chalk">Reviewed locally via pulldemon</code> footer.</span>
              </li>
            </ul>
          </div>

          <div class="flex flex-wrap items-center gap-3 pt-2">
            <a
              href="https://github.com/harlan-zw/pulld"
              target="_blank"
              rel="noopener"
              class="inline-flex items-center justify-center gap-2 min-h-11 px-5 rounded-full bg-chalk text-ink text-sm font-bold hover:bg-white transition-colors"
            >
              <UIcon name="i-simple-icons-github" class="size-4" aria-hidden="true" />
              <span>Deploy from GitHub</span>
            </a>
            <a
              href="https://github.com/harlan-zw/pulld/blob/main/LICENSE.md"
              target="_blank"
              rel="noopener"
              class="inline-flex items-center min-h-11 px-3 font-mono text-xs font-bold text-chalk/80 underline underline-offset-4 hover:text-mint transition-colors"
            >
              Read MIT license →
            </a>
          </div>
        </div>

        <!-- White-label license -->
        <div class="p-6 sm:p-8 flex flex-col justify-between gap-7">
          <div class="space-y-5">
            <div class="flex items-baseline justify-between gap-4 border-b border-white/10 pb-5">
              <div>
                <h3 class="text-xl font-extrabold tracking-tight text-chalk">
                  White-label license
                </h3>
                <p class="text-sm text-chalk/60 mt-1">
                  One-time payment. Offline Ed25519 key.
                </p>
              </div>
              <span class="font-mono text-sm font-bold text-hazard shrink-0">Coming soon</span>
            </div>

            <ul class="space-y-3 text-[15px] leading-relaxed text-chalk/85">
              <li class="flex items-start gap-2.5">
                <UIcon name="i-lucide-check" class="size-4 text-hazard shrink-0 mt-1" aria-hidden="true" />
                <span>Removes the default attribution footer or renders your signed <code class="font-mono text-[13px] text-chalk">customFooter</code>.</span>
              </li>
              <li class="flex items-start gap-2.5">
                <UIcon name="i-lucide-check" class="size-4 text-hazard shrink-0 mt-1" aria-hidden="true" />
                <span>Verifies locally with Ed25519. Zero account, zero telemetry, zero recurring seat tax.</span>
              </li>
              <li class="flex items-start gap-2.5">
                <UIcon name="i-lucide-check" class="size-4 text-hazard shrink-0 mt-1" aria-hidden="true" />
                <span>Set <code class="font-mono text-[13px] text-chalk">PULLD_LICENSE_KEY</code> in your environment or <code class="font-mono text-[13px] text-chalk">licenseKey</code> in <code class="font-mono text-[13px] text-chalk">.pulld.yaml</code>.</span>
              </li>
            </ul>

            <div class="rounded-xl border border-white/10 overflow-hidden">
              <CodeBlock :code="licenseYaml" lang="yaml" class="!py-3.5 !px-4 !text-[13px]" />
            </div>
          </div>

          <div class="flex flex-wrap items-center gap-3 pt-2">
            <a
              href="https://github.com/sponsors/harlan-zw"
              target="_blank"
              rel="noopener"
              class="inline-flex items-center justify-center gap-2 min-h-11 px-5 rounded-full border border-hazard/60 bg-hazard/12 text-hazard text-sm font-bold hover:bg-hazard hover:text-obsidian transition-colors"
            >
              <span>Sponsor on GitHub</span>
            </a>
            <a
              href="https://github.com/harlan-zw/pulld#white-labeling-and-offline-license-keys"
              target="_blank"
              rel="noopener"
              class="inline-flex items-center min-h-11 px-3 font-mono text-xs font-bold text-chalk/80 underline underline-offset-4 hover:text-hazard transition-colors"
            >
              White-label docs →
            </a>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
