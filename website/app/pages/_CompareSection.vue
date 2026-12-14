<script setup lang="ts">
interface CompareRow {
  dimension: string
  pulldemon: string
  hosted: string
}

const rows: CompareRow[] = [
  {
    dimension: 'Credential custody and E2EE',
    pulldemon: 'Local logins stay on your host. Plane 2 GitHub Actions snapshots seal with X25519 + AES-256-GCM on relay.pulld.dev, or self-host from a repo clone.',
    hosted: 'Uploads your Claude or ChatGPT tokens to a third-party cloud.',
  },
  {
    dimension: 'Review runner cost',
    pulldemon: '$0 per seat. Uses your existing CLI subscriptions with public relay.pulld.dev or your own Cloudflare Workers relay.',
    hosted: 'Per-org or per-seat monthly fees plus GitHub Actions runner minutes.',
  },
  {
    dimension: 'Onboarding and setup',
    pulldemon: '60-second setup via npx pulldemon login, init, service install, and ui. Optional monitors.yml@v0 for scheduled checks.',
    hosted: 'Adds workflow YAML files in every repo or requires hosted runner permissions.',
  },
  {
    dimension: 'Sandbox and lanes',
    pulldemon: 'Per-job bwrap, Seatbelt, or Docker isolation. Base-pinned .pulld.yaml plus separate review and patch lanes with daily caps.',
    hosted: 'Shared multi-tenant cloud runtime with hosted prompt and policy defaults.',
  },
  {
    dimension: 'Rate limits and control',
    pulldemon: 'Rotates local agent providers on 429. Pause or resume lanes live in loopback pulld ui (127.0.0.1:4319) or pulld pause.',
    hosted: 'Single vendor quota or hosted service outages stall open pull requests.',
  },
]
</script>

<template>
  <section id="compare" class="pulld-band-chalk border-t border-ink/12">
    <div class="pulld-wrap space-y-8">
      <div class="max-w-2xl space-y-3">
        <h2 class="pulld-section-h2 text-ink">
          Local daemon vs hosted PR bots.
        </h2>
        <p class="text-base sm:text-lg leading-relaxed text-ink/72">
          Hosted bots store your model tokens and bill per seat. Pulldemon runs on hardware you already own with Plane 2 X25519 snapshot E2EE or a self-hosted relay.
        </p>
      </div>

      <div class="rounded-2xl bg-chalk-card border border-ink/15 shadow-sm overflow-hidden">
        <div class="overflow-x-auto">
          <table class="w-full text-left border-collapse">
            <thead>
              <tr class="border-b border-ink/12 bg-white/75">
                <th scope="col" class="py-4 px-5 sm:px-6 font-mono text-xs font-bold uppercase tracking-wider text-ink-muted w-[22%] min-w-[150px]">
                  Area
                </th>
                <th scope="col" class="py-4 px-5 sm:px-6 text-sm font-extrabold text-ink w-[39%] min-w-[240px]">
                  <span class="inline-flex items-center gap-2">
                    <PulldemonMark :size="18" />
                    <span>Pulldemon (local daemon)</span>
                  </span>
                </th>
                <th scope="col" class="py-4 px-5 sm:px-6 text-sm font-bold text-ink-muted w-[39%] min-w-[240px]">
                  Hosted SaaS PR bots
                </th>
              </tr>
            </thead>
            <tbody class="divide-y divide-ink/10 text-[15px] leading-relaxed">
              <tr
                v-for="row in rows"
                :key="row.dimension"
                class="align-top"
              >
                <th scope="row" class="py-4 px-5 sm:px-6 font-mono text-[13px] font-bold text-ink">
                  {{ row.dimension }}
                </th>
                <td class="py-4 px-5 sm:px-6 text-ink font-medium bg-white/45">
                  <div class="flex items-start gap-2.5">
                    <UIcon name="i-lucide-check" class="size-4 text-brand-codex shrink-0 mt-1" aria-hidden="true" />
                    <span>{{ row.pulldemon }}</span>
                  </div>
                </td>
                <td class="py-4 px-5 sm:px-6 text-ink-muted">
                  {{ row.hosted }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  </section>
</template>
