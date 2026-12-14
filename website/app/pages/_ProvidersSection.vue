<script setup lang="ts">
import type { ProviderId } from './_HeroStage.vue'
import { useClipboard, useIntervalFn } from '@vueuse/core'
import { computed, ref, watch } from 'vue'

type SetupProviderId = ProviderId | 'http'
type TraceMode = 'healthy' | 'failover' | 'sleep'
type LaneMode = 'review-only' | 'laptop' | 'server'

const { heroProvider = 'claude' } = defineProps<{
  heroProvider?: ProviderId
}>()

const selectedProvider = ref<SetupProviderId>(heroProvider)
watch(() => heroProvider, (next) => {
  selectedProvider.value = next
})

const traceMode = ref<TraceMode>('failover')
const failoverBeat = ref<1 | 2 | 3>(3)
const failoverPaused = ref(false)
const fleetState = ref<'tripped' | 'green'>('tripped')

const laneMode = ref<LaneMode>('laptop')
const reviewPaused = ref(false)
const patchPaused = ref(false)

watch(laneMode, (next) => {
  reviewPaused.value = false
  patchPaused.value = next === 'review-only'
})

const uiCmd = 'npx pulldemon ui'
const onboardMonitorsCmd = 'pulld onboard owner/repo --relay-url https://relay.pulld.dev --monitors ci-review,dependency-updates,eval-review,security-audit'

useIntervalFn(() => {
  if (traceMode.value !== 'failover' || failoverPaused.value)
    return
  failoverBeat.value = (failoverBeat.value % 3 + 1) as 1 | 2 | 3
}, 2400)

watch(traceMode, (next) => {
  if (next === 'failover')
    failoverBeat.value = 3
})

interface ProviderSpec {
  id: SetupProviderId
  icon: string
  colorClass: string
  label: string
  lang: 'bash'
  snippet: string
}

const providerList: ProviderSpec[] = [
  {
    id: 'claude',
    icon: 'i-simple-icons-claude',
    colorClass: 'text-brand-claude',
    label: 'Claude CLI inside bwrap or Seatbelt',
    lang: 'bash',
    snippet: `claude auth login && npx pulldemon login
npx pulldemon init --mode laptop
npx pulldemon service install
npx pulldemon ui`,
  },
  {
    id: 'codex',
    icon: 'i-simple-icons-openai',
    colorClass: 'text-brand-codex',
    label: 'Codex CLI inside bwrap or Seatbelt',
    lang: 'bash',
    snippet: `codex login && npx pulldemon login
npx pulldemon init --mode laptop
npx pulldemon service install
npx pulldemon ui`,
  },
  {
    id: 'opencode',
    icon: 'i-simple-icons-opencode',
    colorClass: 'text-brand-opencode',
    label: 'opencode CLI inside bwrap or Seatbelt',
    lang: 'bash',
    snippet: `opencode && npx pulldemon login
npx pulldemon init --mode laptop
npx pulldemon service install
npx pulldemon ui`,
  },
  {
    id: 'ollama',
    icon: 'i-simple-icons-ollama',
    colorClass: '',
    label: 'Local Ollama via daemon.env + OS service',
    lang: 'bash',
    snippet: `ollama pull qwen2.5-coder:32b
npx pulldemon login && npx pulldemon init
printf '\\nOLLAMA_HOST=http://127.0.0.1:11434\\nOLLAMA_MODEL=qwen2.5-coder:32b\\n' >> ~/.config/pulld/daemon.env
npx pulldemon service install`,
  },
  {
    id: 'http',
    icon: 'i-lucide-globe',
    colorClass: '',
    label: 'OpenAI-compatible HTTP endpoint via daemon.env',
    lang: 'bash',
    snippet: `npx pulldemon login && npx pulldemon init
printf '\\nPULLD_HTTP_BASE_URL=https://api.example.com/v1\\nPULLD_HTTP_MODEL=gpt-4.1\\nPULLD_HTTP_API_KEY=%s\\n' "$API_KEY" >> ~/.config/pulld/daemon.env
npx pulldemon service install`,
  },
  {
    id: 'agy',
    icon: 'i-simple-icons-googlegemini',
    colorClass: 'text-brand-agy',
    label: 'agy CLI inside bwrap or Seatbelt',
    lang: 'bash',
    snippet: `agy && npx pulldemon login
npx pulldemon init --mode laptop
npx pulldemon service install
npx pulldemon ui`,
  },
]

interface LaneModeSpec {
  reviewMaxConcurrency: number
  patchMaxConcurrency: number
  patchMaxJobsPerDay: number
  yaml: string
}

const laneSpecs: Record<LaneMode, LaneModeSpec> = {
  'review-only': {
    reviewMaxConcurrency: 2,
    patchMaxConcurrency: 1,
    patchMaxJobsPerDay: 0,
    yaml: `mode: laptop
allowedLanes:
  - review
lanes:
  review:
    maxConcurrency: 2
    allowMcps: false
    skills: []
  patch:
    paused: true
    maxConcurrency: 1
    maxJobsPerDay: 0
    minPriorityWhenDegraded: 50`,
  },
  'laptop': {
    reviewMaxConcurrency: 2,
    patchMaxConcurrency: 1,
    patchMaxJobsPerDay: 4,
    yaml: `mode: laptop
lanes:
  review:
    maxConcurrency: 2
    allowMcps: false
    skills: []
  patch:
    maxConcurrency: 1
    maxJobsPerDay: 4
    minPriorityWhenDegraded: 50
    skills: []`,
  },
  'server': {
    reviewMaxConcurrency: 3,
    patchMaxConcurrency: 2,
    patchMaxJobsPerDay: 10,
    yaml: `mode: server
lanes:
  review:
    maxConcurrency: 3
    allowMcps: false
    skills: []
  patch:
    maxConcurrency: 2
    maxJobsPerDay: 10
    minPriorityWhenDegraded: 50
    skills: []`,
  },
}

const currentLaneSpec = computed(() => laneSpecs[laneMode.value])
const laneControlCmd = computed(() => {
  if (reviewPaused.value && patchPaused.value)
    return 'pulld resume all'
  if (patchPaused.value)
    return 'pulld resume patch'
  if (reviewPaused.value)
    return 'pulld resume review'
  return 'pulld pause patch'
})

const activeSpec = computed(() => providerList.find(p => p.id === selectedProvider.value) ?? providerList[0]!)
const isFailover = computed(() => traceMode.value === 'failover')
const isSleep = computed(() => traceMode.value === 'sleep')

const claudeStatus = computed(() => {
  if (isSleep.value)
    return { label: 'asleep', dot: 'bg-white/25', text: 'text-chalk/45' }
  if (!isFailover.value)
    return { label: 'active', dot: 'bg-mint pulld-pulse-dot', text: 'text-mint' }
  if (failoverBeat.value === 1)
    return { label: 'running', dot: 'bg-mint pulld-pulse-dot', text: 'text-mint' }
  return { label: '429', dot: 'bg-hazard', text: 'text-hazard' }
})

const codexStatus = computed(() => {
  if (isSleep.value)
    return { label: 'asleep', dot: 'bg-white/25', text: 'text-chalk/45' }
  if (!isFailover.value || failoverBeat.value === 1)
    return { label: 'standby', dot: 'bg-white/25', text: 'text-chalk/45' }
  if (failoverBeat.value === 2)
    return { label: 'handoff', dot: 'bg-hazard pulld-pulse-dot', text: 'text-hazard' }
  return { label: 'active', dot: 'bg-mint pulld-pulse-dot', text: 'text-mint' }
})

const failoverPool = computed(() => [
  {
    name: 'claude',
    icon: 'i-simple-icons-claude',
    iconClass: 'text-brand-claude',
    status: claudeStatus.value.label,
    dotClass: claudeStatus.value.dot,
    textClass: claudeStatus.value.text,
    clickable: true,
    targetMode: 'healthy' as TraceMode,
  },
  {
    name: 'codex',
    icon: 'i-simple-icons-openai',
    iconClass: 'text-brand-codex',
    status: codexStatus.value.label,
    dotClass: codexStatus.value.dot,
    textClass: codexStatus.value.text,
    clickable: true,
    targetMode: 'failover' as TraceMode,
  },
  {
    name: 'opencode',
    icon: 'i-simple-icons-opencode',
    iconClass: 'text-brand-opencode',
    status: isSleep.value ? 'asleep' : 'standby',
    dotClass: 'bg-white/25',
    textClass: 'text-chalk/45',
    clickable: false,
    targetMode: 'failover' as TraceMode,
  },
  {
    name: 'relay BYO',
    icon: 'i-simple-icons-cloudflare',
    iconClass: 'text-brand-cloudflare',
    status: isSleep.value ? 'active' : 'sleep only',
    dotClass: isSleep.value ? 'bg-mint pulld-pulse-dot' : 'bg-white/25',
    textClass: isSleep.value ? 'text-mint' : 'text-chalk/45',
    clickable: true,
    targetMode: 'sleep' as TraceMode,
  },
])

const isFleetTripped = computed(() => fleetState.value === 'tripped')

const ciRuns = computed(() =>
  isFleetTripped.value
    ? ['pass', 'pass', 'pass', 'pass', 'pass', 'fail']
    : ['pass', 'pass', 'pass', 'pass', 'pass', 'pass'],
)

const { copy: copySnippet, copied: snippetCopied } = useClipboard()
const { copy: copyUiCmd, copied: uiCmdCopied } = useClipboard({ source: uiCmd })
const { copy: copyMonitorsCmd, copied: monitorsCmdCopied } = useClipboard({ source: onboardMonitorsCmd })
</script>

<template>
  <section id="providers" class="pulld-band-dark">
    <div class="pulld-wrap space-y-16">
      <div class="max-w-2xl space-y-3">
        <h2 class="pulld-section-h2 text-chalk">
          Use the CLIs you already pay for.<br>
          <span class="text-chalk/48">(Skip the per-seat PR bot.)</span>
        </h2>
        <p class="text-base sm:text-lg leading-relaxed text-chalk/70">
          Keep your agent provider logins on your own machine. On rate limits, Pulld rotates local CLIs automatically. When your laptop sleeps, an optional BYO API key handles read-only reviews on your relay.
        </p>
      </div>

      <div class="grid lg:grid-cols-[1.06fr_0.94fr] gap-6 items-stretch">
        <!-- Left: Live Animated 429 Failover + Sleep Fallback Console -->
        <div
          class="pulld-instrument flex flex-col justify-between min-w-0"
          @mouseenter="failoverPaused = true"
          @mouseleave="failoverPaused = false"
        >
          <div>
            <div class="pulld-instrument-bar">
              <div class="flex items-center gap-2.5 font-mono text-[13px]">
                <span class="text-chalk font-semibold">{{ isSleep ? 'cf-relay' : 'pulld start' }}</span>
                <span class="text-chalk/45">SQLite #418</span>
              </div>

              <div
                class="inline-flex rounded-md bg-white/[0.05] border border-white/10 p-0.5"
                role="tablist"
                aria-label="Daemon run trace"
              >
                <button
                  type="button"
                  role="tab"
                  :aria-selected="traceMode === 'healthy'"
                  class="min-h-11 sm:min-h-8 px-2.5 sm:px-3 rounded-sm font-mono text-xs font-semibold cursor-pointer transition-colors"
                  :class="traceMode === 'healthy' ? 'bg-chalk text-ink' : 'text-chalk/65 hover:text-chalk'"
                  @click="traceMode = 'healthy'"
                >
                  Normal run
                </button>
                <button
                  type="button"
                  role="tab"
                  :aria-selected="traceMode === 'failover'"
                  class="min-h-11 sm:min-h-8 px-2.5 sm:px-3 rounded-sm font-mono text-xs font-semibold cursor-pointer transition-colors"
                  :class="traceMode === 'failover' ? 'bg-chalk text-ink' : 'text-chalk/65 hover:text-chalk'"
                  @click="traceMode = 'failover'"
                >
                  429 failover
                </button>
                <button
                  type="button"
                  role="tab"
                  :aria-selected="traceMode === 'sleep'"
                  class="min-h-11 sm:min-h-8 px-2.5 sm:px-3 rounded-sm font-mono text-xs font-semibold cursor-pointer transition-colors"
                  :class="traceMode === 'sleep' ? 'bg-chalk text-ink' : 'text-chalk/65 hover:text-chalk'"
                  @click="traceMode = 'sleep'"
                >
                  Sleep fallback
                </button>
              </div>
            </div>

            <!-- 4-provider colored logo strip -->
            <div class="grid grid-cols-2 sm:grid-cols-4 border-b border-white/10 divide-y sm:divide-y-0 sm:divide-x divide-white/10 bg-strip">
              <button
                v-for="item in failoverPool"
                :key="item.name"
                type="button"
                class="px-4 py-3.5 flex flex-col gap-1 text-left transition-colors"
                :class="item.clickable ? 'cursor-pointer hover:bg-white/[0.03]' : 'cursor-default'"
                @click="item.clickable && (traceMode = item.targetMode)"
              >
                <div class="flex items-center gap-2 font-mono text-[13px] font-bold text-chalk">
                  <span class="size-2 rounded-full shrink-0" :class="item.dotClass" aria-hidden="true" />
                  <UIcon :name="item.icon" class="size-3.5 shrink-0" :class="item.iconClass" aria-hidden="true" />
                  <span class="truncate">{{ item.name }}</span>
                </div>
                <span class="font-mono text-xs pl-4 transition-colors" :class="item.textClass">
                  {{ item.status }}
                </span>
              </button>
            </div>
          </div>

          <!-- Visual handoff stage -->
          <div class="px-5 py-6 bg-panel border-b border-white/[0.08] flex items-center justify-center gap-4 sm:gap-6">
            <template v-if="!isSleep">
              <div
                class="flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl border transition-all duration-300"
                :class="!isFailover || failoverBeat === 1
                  ? 'border-mint/50 bg-terminal text-chalk'
                  : 'border-hazard/50 bg-hazard/[0.07] text-chalk/70'"
              >
                <UIcon name="i-simple-icons-claude" class="size-5 text-brand-claude shrink-0" aria-hidden="true" />
                <span class="font-mono text-[13px] font-bold">claude</span>
                <span
                  class="font-mono text-xs px-1.5 py-0.5 rounded"
                  :class="!isFailover || failoverBeat === 1 ? 'bg-mint/15 text-mint' : 'bg-hazard/20 text-hazard'"
                >
                  {{ !isFailover || failoverBeat === 1 ? '200' : '429' }}
                </span>
              </div>

              <div class="relative flex items-center w-16 sm:w-20 h-5 justify-center overflow-hidden select-none" aria-hidden="true">
                <span
                  class="w-full border-t"
                  :class="isFailover ? 'border-dashed border-hazard/60' : 'border-white/15'"
                />
                <span
                  v-if="isFailover"
                  class="absolute left-0 size-2 rounded-full bg-hazard shadow-[0_0_8px_var(--color-hazard)] pulld-packet-right"
                />
                <UIcon
                  name="i-lucide-chevron-right"
                  class="absolute right-0 size-3.5"
                  :class="isFailover ? 'text-hazard' : 'text-white/25'"
                />
              </div>

              <div
                class="flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl border transition-all duration-300"
                :class="isFailover && failoverBeat >= 2
                  ? 'border-mint/55 bg-terminal text-chalk shadow-[0_0_24px_-10px_rgba(91,228,168,0.4)]'
                  : 'border-white/10 bg-bar text-chalk/45'"
              >
                <UIcon name="i-simple-icons-openai" class="size-5 text-brand-codex shrink-0" aria-hidden="true" />
                <span class="font-mono text-[13px] font-bold">codex</span>
                <span
                  v-if="isFailover && failoverBeat >= 2"
                  class="font-mono text-xs px-1.5 py-0.5 rounded bg-mint/15 text-mint"
                >
                  200
                </span>
              </div>
            </template>

            <template v-else>
              <div class="flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl border border-white/12 bg-bar text-chalk/55">
                <PulldemonMark :size="18" class="text-chalk/45 shrink-0" />
                <span class="font-mono text-[13px] font-bold">local daemon</span>
                <span class="font-mono text-xs px-1.5 py-0.5 rounded bg-white/10 text-chalk/60">
                  asleep
                </span>
              </div>

              <div class="relative flex items-center w-16 sm:w-20 h-5 justify-center overflow-hidden select-none" aria-hidden="true">
                <span class="w-full border-t border-dashed border-hazard/60" />
                <span class="absolute left-0 size-2 rounded-full bg-hazard shadow-[0_0_8px_var(--color-hazard)] pulld-packet-right" />
                <UIcon name="i-lucide-chevron-right" class="absolute right-0 size-3.5 text-hazard" />
              </div>

              <div class="flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl border border-mint/55 bg-terminal text-chalk shadow-[0_0_24px_-10px_rgba(91,228,168,0.4)]">
                <UIcon name="i-simple-icons-cloudflare" class="size-5 text-brand-cloudflare shrink-0" aria-hidden="true" />
                <span class="font-mono text-[13px] font-bold">BYO API key</span>
                <span class="font-mono text-xs px-1.5 py-0.5 rounded bg-mint/15 text-mint">
                  read-only
                </span>
              </div>
            </template>
          </div>

          <!-- Compact live trace -->
          <div class="pulld-term space-y-1.5 !py-4">
            <template v-if="traceMode === 'healthy'">
              <div class="flex gap-3">
                <span class="text-chalk/35 select-none shrink-0">14:02:01</span>
                <span><span class="shj-var">attempt #1</span> <span class="shj-func">claude</span> <span class="text-chalk/48">in bwrap</span></span>
              </div>
              <div class="flex gap-3">
                <span class="text-chalk/35 select-none shrink-0">14:02:18</span>
                <span class="text-mint font-semibold">pnpm check exited 0 (0 findings)</span>
              </div>
            </template>

            <template v-else-if="traceMode === 'failover'">
              <div
                class="flex gap-3 transition-opacity duration-300"
                :class="failoverBeat >= 2 ? 'opacity-100' : 'opacity-30'"
              >
                <span class="text-chalk/35 select-none shrink-0">14:02:05</span>
                <span class="text-hazard font-semibold">claude returned 429. Handing task attempt to codex.</span>
              </div>
              <div
                class="flex gap-3 transition-opacity duration-300"
                :class="failoverBeat >= 3 ? 'opacity-100' : 'opacity-30'"
              >
                <span class="text-chalk/35 select-none shrink-0">14:02:21</span>
                <span class="text-mint font-semibold">codex finished SQLite #418 (0 findings)</span>
              </div>
            </template>

            <template v-else>
              <div class="flex gap-3">
                <span class="text-chalk/35 select-none shrink-0">02:14:01</span>
                <span class="text-hazard font-semibold">Local daemon offline. Routing read-only review via PULLD_FALLBACK_API_KEY.</span>
              </div>
              <div class="flex gap-3">
                <span class="text-chalk/35 select-none shrink-0">02:14:15</span>
                <span class="text-mint font-semibold">Completed via Worker sleep fallback (anthropic, 1/20 hourly budget)</span>
              </div>
            </template>
          </div>
        </div>

        <!-- Right: Warm Chalk Setup Surface inside Obsidian -->
        <div class="rounded-2xl bg-chalk text-ink overflow-hidden flex flex-col justify-between min-w-0">
          <div class="p-6 sm:p-7 space-y-5">
            <div class="flex items-baseline justify-between gap-3">
              <h3 class="text-lg font-extrabold tracking-tight text-ink">
                Connect your agent provider
              </h3>
              <span class="font-mono text-[13px] text-ink-muted">6 adapters</span>
            </div>

            <div class="grid grid-cols-2 sm:grid-cols-3 gap-2" role="tablist" aria-label="Select agent provider">
              <button
                v-for="item in providerList"
                :key="item.id"
                type="button"
                role="tab"
                :aria-selected="selectedProvider === item.id"
                class="min-h-11 px-3 rounded-lg border font-mono text-[13px] font-bold cursor-pointer transition-colors inline-flex items-center justify-center gap-2"
                :class="selectedProvider === item.id
                  ? 'bg-ink text-chalk border-ink'
                  : 'bg-chalk-card text-ink/85 border-ink/15 hover:border-ink/42'"
                @click="selectedProvider = item.id"
              >
                <UIcon
                  :name="item.icon"
                  class="size-3.5 shrink-0"
                  :class="item.colorClass || (selectedProvider === item.id ? 'text-chalk' : 'text-ink')"
                  aria-hidden="true"
                />
                <span>{{ item.id }}</span>
              </button>
            </div>

            <div class="rounded-xl bg-terminal text-chalk border border-ink/12 overflow-hidden">
              <div class="px-4 py-2.5 border-b border-white/[0.08] flex items-center justify-between gap-2 bg-panel">
                <span class="font-mono text-xs text-chalk/60 truncate">{{ activeSpec.label }}</span>
                <button
                  type="button"
                  class="shrink-0 min-h-11 sm:min-h-9 px-3 rounded-md border font-mono text-xs font-semibold cursor-pointer transition-colors"
                  :class="snippetCopied
                    ? 'border-mint/50 bg-mint text-obsidian'
                    : 'border-white/15 bg-white/[0.04] text-chalk/88 hover:border-white/32 hover:text-white'"
                  @click="copySnippet(activeSpec.snippet)"
                >
                  {{ snippetCopied ? 'Copied' : 'Copy' }}
                </button>
              </div>
              <CodeBlock :code="activeSpec.snippet" :lang="activeSpec.lang" class="!p-4 !text-[13px]" />
            </div>
          </div>

          <div class="border-t border-ink/10 bg-chalk-card/70 px-6 sm:px-7 py-4 flex flex-wrap items-center justify-between gap-3">
            <div class="flex items-center gap-2 font-mono text-[13px] text-ink min-w-0">
              <span class="text-brand-codex font-bold select-none">$</span>
              <code class="truncate font-semibold">{{ uiCmd }}</code>
            </div>

            <div class="flex items-center gap-3 shrink-0">
              <button
                type="button"
                class="min-h-11 sm:min-h-9 px-3 rounded-md border border-ink/18 bg-white hover:border-ink/45 font-mono text-xs font-bold text-ink cursor-pointer transition-colors"
                @click="copyUiCmd()"
              >
                {{ uiCmdCopied ? 'Copied' : 'Copy' }}
              </button>
              <a
                href="https://github.com/harlan-zw/pulld/blob/main/docs/guides/sandbox.md"
                target="_blank"
                rel="noopener"
                class="font-mono text-xs font-bold text-ink underline underline-offset-4 hover:text-vermilion-aa"
              >
                Sandbox guide →
              </a>
              <a
                href="https://github.com/harlan-zw/pulld#60-second-quickstart-zero-infra"
                target="_blank"
                rel="noopener"
                class="font-mono text-xs font-bold text-ink underline underline-offset-4 hover:text-vermilion-aa"
              >
                Docs →
              </a>
            </div>
          </div>
        </div>
      </div>

      <!-- Execution Lanes & Local Dashboard (127.0.0.1:4319) -->
      <div id="lanes" class="pt-14 border-t border-white/10 space-y-7">
        <div class="flex flex-wrap items-end justify-between gap-5">
          <div class="max-w-2xl space-y-2">
            <h3 class="text-2xl sm:text-3xl font-extrabold tracking-tight text-chalk text-balance">
              Separate fast reviews from verified patches.
            </h3>
            <p class="text-base leading-relaxed text-chalk/68">
              Configure <code class="font-mono text-[14px] text-chalk">lanes.review</code> and <code class="font-mono text-[14px] text-chalk">lanes.patch</code> in <code class="font-mono text-[14px] text-chalk">profile.yaml</code>. Inspect or pause lanes live in the loopback-only <code class="font-mono text-[14px] text-chalk">127.0.0.1:4319</code> UI or with <code class="font-mono text-[14px] text-chalk">pulld status</code>.
            </p>
          </div>

          <div
            class="inline-flex rounded-md bg-white/[0.05] border border-white/10 p-0.5"
            role="tablist"
            aria-label="Execution lane mode"
          >
            <button
              v-for="mode in (['review-only', 'laptop', 'server'] as LaneMode[])"
              :key="mode"
              type="button"
              role="tab"
              :aria-selected="laneMode === mode"
              class="min-h-11 sm:min-h-9 px-3 rounded-sm font-mono text-xs font-semibold cursor-pointer transition-colors"
              :class="laneMode === mode ? 'bg-chalk text-ink' : 'text-chalk/65 hover:text-chalk'"
              @click="laneMode = mode"
            >
              {{ mode }}
            </button>
          </div>
        </div>

        <div class="grid lg:grid-cols-[0.95fr_1.05fr] gap-6 items-stretch">
          <!-- Left: profile.yaml lanes config -->
          <div class="pulld-instrument flex flex-col justify-between min-w-0">
            <div class="pulld-instrument-bar">
              <div class="flex items-center gap-2 font-mono text-[13px]">
                <span class="text-chalk font-semibold">~/.config/pulld/profile.yaml</span>
              </div>
              <span class="font-mono text-xs text-chalk/50">pulld init --mode {{ laneMode }}</span>
            </div>
            <CodeBlock :code="currentLaneSpec.yaml" lang="yaml" class="flex-1 !py-4 !px-5 !text-[13px]" />
          </div>

          <!-- Right: Interactive Local Dashboard Preview (127.0.0.1:4319) -->
          <div class="pulld-instrument flex flex-col justify-between min-w-0">
            <div class="pulld-instrument-bar">
              <div class="flex items-center gap-2.5 font-mono text-[13px]">
                <span class="size-2 rounded-full bg-mint pulld-pulse-dot" aria-hidden="true" />
                <span class="text-chalk font-semibold">http://127.0.0.1:4319</span>
                <span class="text-chalk/45">loopback only</span>
              </div>
              <span class="font-mono text-xs text-mint">pulld ui</span>
            </div>

            <div class="p-5 space-y-4 bg-terminal flex-1 flex flex-col justify-between">
              <div class="grid sm:grid-cols-2 gap-3.5">
                <!-- Review lane card -->
                <div class="rounded-lg border border-white/10 bg-panel p-4 space-y-3">
                  <div class="flex items-center justify-between gap-2">
                    <span class="font-mono text-sm font-bold text-chalk">lanes.review</span>
                    <span
                      class="font-mono text-xs font-semibold"
                      :class="reviewPaused ? 'text-hazard' : 'text-mint'"
                    >
                      {{ reviewPaused ? 'paused' : 'active' }}
                    </span>
                  </div>
                  <div class="font-mono text-xs text-chalk/65 space-y-1">
                    <div>maxConcurrency: <span class="text-chalk">{{ currentLaneSpec.reviewMaxConcurrency }}</span></div>
                    <div>allowMcps: <span class="text-chalk">false</span></div>
                  </div>
                  <button
                    type="button"
                    class="w-full min-h-11 sm:min-h-9 rounded-md border font-mono text-xs font-semibold cursor-pointer transition-colors"
                    :class="reviewPaused
                      ? 'border-mint/50 bg-mint text-obsidian'
                      : 'border-white/15 bg-white/[0.04] text-chalk hover:border-white/35'"
                    @click="reviewPaused = !reviewPaused"
                  >
                    {{ reviewPaused ? 'Resume review lane' : 'Pause review lane' }}
                  </button>
                </div>

                <!-- Patch lane card -->
                <div class="rounded-lg border border-white/10 bg-panel p-4 space-y-3">
                  <div class="flex items-center justify-between gap-2">
                    <span class="font-mono text-sm font-bold text-chalk">lanes.patch</span>
                    <span
                      class="font-mono text-xs font-semibold"
                      :class="patchPaused ? 'text-hazard' : 'text-mint'"
                    >
                      {{ patchPaused ? 'paused' : 'active' }}
                    </span>
                  </div>
                  <div class="font-mono text-xs text-chalk/65 space-y-1">
                    <div>maxConcurrency: <span class="text-chalk">{{ currentLaneSpec.patchMaxConcurrency }}</span></div>
                    <div>maxJobsPerDay: <span class="text-chalk">{{ currentLaneSpec.patchMaxJobsPerDay }}</span></div>
                  </div>
                  <button
                    type="button"
                    class="w-full min-h-11 sm:min-h-9 rounded-md border font-mono text-xs font-semibold cursor-pointer transition-colors"
                    :class="patchPaused
                      ? 'border-mint/50 bg-mint text-obsidian'
                      : 'border-white/15 bg-white/[0.04] text-chalk hover:border-white/35'"
                    @click="patchPaused = !patchPaused"
                  >
                    {{ patchPaused ? 'Resume patch lane' : 'Pause patch lane' }}
                  </button>
                </div>
              </div>

              <div class="rounded-md border border-white/10 bg-bar px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 font-mono text-xs">
                <div class="flex items-center gap-2 text-chalk">
                  <span class="text-mint font-bold select-none">$</span>
                  <span>{{ laneControlCmd }}</span>
                </div>
                <span class="text-chalk/50">0600 Unix control socket</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Built-in Monitors: ONE Unified Hairline Hardware Rack -->
      <div id="monitors" class="pt-14 border-t border-white/10 space-y-7">
        <div class="flex flex-wrap items-end justify-between gap-5">
          <div class="max-w-2xl space-y-2">
            <h3 class="text-2xl sm:text-3xl font-extrabold tracking-tight text-chalk text-balance">
              Built-in monitors. Zero tokens on clean runs.
            </h3>
            <p class="text-base leading-relaxed text-chalk/68">
              Scheduled monitors run through <code class="font-mono text-[14px] text-chalk">monitors.yml@v0</code> in GitHub Actions and keep <code class="font-mono text-[14px] text-chalk">tool-secrets</code> off your daemon. Catch up safely after laptop wake with <code class="font-mono text-[14px] text-chalk">pulld monitors run</code>.
            </p>
          </div>

          <div
            class="inline-flex rounded-md bg-white/[0.05] border border-white/10 p-0.5"
            role="tablist"
            aria-label="Monitor pre-flight state"
          >
            <button
              type="button"
              role="tab"
              :aria-selected="isFleetTripped"
              class="min-h-11 sm:min-h-9 px-3 rounded-sm font-mono text-xs font-semibold cursor-pointer transition-colors"
              :class="isFleetTripped ? 'bg-chalk text-ink' : 'text-chalk/65 hover:text-chalk'"
              @click="fleetState = 'tripped'"
            >
              Active fleet
            </button>
            <button
              type="button"
              role="tab"
              :aria-selected="!isFleetTripped"
              class="min-h-11 sm:min-h-9 px-3 rounded-sm font-mono text-xs font-semibold cursor-pointer transition-colors"
              :class="!isFleetTripped ? 'bg-chalk text-ink' : 'text-chalk/65 hover:text-chalk'"
              @click="fleetState = 'green'"
            >
              All green
            </button>
          </div>
        </div>

        <!-- Single unified 3x2 hairline instrument rack -->
        <div class="pulld-instrument bg-panel">
          <div class="grid sm:grid-cols-2 lg:grid-cols-3">
            <!-- 1. ci-review -->
            <div class="p-5 sm:p-6 border-b border-white/10 sm:border-r flex flex-col justify-between gap-4">
              <div class="flex items-center justify-between gap-2">
                <div class="flex items-center gap-2.5 font-mono text-sm font-bold text-chalk">
                  <UIcon name="i-simple-icons-githubactions" class="size-4.5 text-brand-ghactions shrink-0" aria-hidden="true" />
                  <span>ci-review</span>
                </div>
                <span
                  class="inline-flex items-center gap-1.5 font-mono text-xs font-semibold"
                  :class="isFleetTripped ? 'text-hazard' : 'text-chalk/45'"
                >
                  <span class="size-2 rounded-full" :class="isFleetTripped ? 'bg-hazard pulld-pulse-dot' : 'bg-mint/70'" aria-hidden="true" />
                  {{ isFleetTripped ? 'Wakes' : '0 tokens' }}
                </span>
              </div>

              <div class="grid grid-cols-6 gap-1.5" aria-hidden="true">
                <div
                  v-for="(state, i) in ciRuns"
                  :key="i"
                  class="h-8 rounded-md border flex items-center justify-center transition-colors"
                  :class="state === 'fail'
                    ? 'border-vermilion/60 bg-vermilion/20 text-vermilion-soft'
                    : 'border-mint/25 bg-mint/10 text-mint'"
                >
                  <UIcon :name="state === 'fail' ? 'i-lucide-x' : 'i-lucide-check'" class="size-3.5" />
                </div>
              </div>
            </div>

            <!-- 2. dependency-updates -->
            <div class="p-5 sm:p-6 border-b border-white/10 lg:border-r flex flex-col justify-between gap-4">
              <div class="flex items-center justify-between gap-2">
                <div class="flex items-center gap-2.5 font-mono text-sm font-bold text-chalk">
                  <UIcon name="i-simple-icons-pnpm" class="size-4.5 text-brand-pnpm shrink-0" aria-hidden="true" />
                  <span>dependency-updates</span>
                </div>
                <span
                  class="inline-flex items-center gap-1.5 font-mono text-xs font-semibold"
                  :class="isFleetTripped ? 'text-hazard' : 'text-chalk/45'"
                >
                  <span class="size-2 rounded-full" :class="isFleetTripped ? 'bg-hazard pulld-pulse-dot' : 'bg-mint/70'" aria-hidden="true" />
                  {{ isFleetTripped ? '2 PRs' : '0 tokens' }}
                </span>
              </div>

              <div class="space-y-1.5 font-mono text-xs">
                <div class="rounded-md border border-white/10 bg-terminal px-3 py-1.5 flex items-center justify-between text-chalk/80">
                  <span>minor + patch</span>
                  <span :class="isFleetTripped ? 'text-hazard' : 'text-mint'">
                    {{ isFleetTripped ? 'PR #1' : 'current' }}
                  </span>
                </div>
                <div class="rounded-md border border-dashed border-white/12 bg-terminal/50 px-3 py-1.5 flex items-center justify-between text-chalk/55 ml-3">
                  <span>package-release-notes</span>
                  <span>{{ isFleetTripped ? 'PR #2' : '0' }}</span>
                </div>
              </div>
            </div>

            <!-- 3. eval-review -->
            <div class="p-5 sm:p-6 border-b border-white/10 sm:border-r lg:border-r-0 flex flex-col justify-between gap-4">
              <div class="flex items-center justify-between gap-2">
                <div class="flex items-center gap-2.5 font-mono text-sm font-bold text-chalk">
                  <UIcon name="i-lucide-sliders-horizontal" class="size-4.5 text-hazard shrink-0" aria-hidden="true" />
                  <span>eval-review</span>
                </div>
                <span
                  class="inline-flex items-center gap-1.5 font-mono text-xs font-semibold"
                  :class="isFleetTripped ? 'text-hazard' : 'text-chalk/45'"
                >
                  <span class="size-2 rounded-full" :class="isFleetTripped ? 'bg-hazard pulld-pulse-dot' : 'bg-mint/70'" aria-hidden="true" />
                  {{ isFleetTripped ? 'Drift' : '0 tokens' }}
                </span>
              </div>

              <div class="rounded-md border border-white/10 bg-terminal px-3 py-2 flex items-center justify-between gap-2 font-mono text-xs">
                <span class="text-chalk/75 truncate">dismissed findings replay</span>
                <span :class="isFleetTripped ? 'text-hazard' : 'text-mint'" class="shrink-0">
                  {{ isFleetTripped ? 'preset tune' : 'in bounds' }}
                </span>
              </div>
            </div>

            <!-- 4. security-audit -->
            <div class="p-5 sm:p-6 border-b lg:border-b-0 border-white/10 lg:border-r flex flex-col justify-between gap-4">
              <div class="flex items-center justify-between gap-2">
                <div class="flex items-center gap-2.5 font-mono text-sm font-bold text-chalk">
                  <UIcon name="i-lucide-shield-alert" class="size-4.5 text-vermilion-soft shrink-0" aria-hidden="true" />
                  <span>security-audit</span>
                </div>
                <span
                  class="inline-flex items-center gap-1.5 font-mono text-xs font-semibold"
                  :class="isFleetTripped ? 'text-hazard' : 'text-chalk/45'"
                >
                  <span class="size-2 rounded-full" :class="isFleetTripped ? 'bg-hazard pulld-pulse-dot' : 'bg-mint/70'" aria-hidden="true" />
                  {{ isFleetTripped ? '1 advisory' : '0 tokens' }}
                </span>
              </div>

              <div class="rounded-md border border-white/10 bg-terminal px-3 py-2 flex items-center justify-between gap-2 font-mono text-xs">
                <span class="text-chalk/75 truncate">GH_TOKEN only</span>
                <span :class="isFleetTripped ? 'text-vermilion-soft' : 'text-mint'" class="shrink-0">
                  {{ isFleetTripped ? 'fix PR' : 'clean' }}
                </span>
              </div>
            </div>

            <!-- 5. custom script: -->
            <div class="p-5 sm:p-6 border-b sm:border-b-0 border-white/10 sm:border-r flex flex-col justify-between gap-4">
              <div class="flex items-center justify-between gap-2">
                <div class="flex items-center gap-2.5 font-mono text-sm font-bold text-chalk">
                  <UIcon name="i-simple-icons-sentry" class="size-4.5 text-brand-sentry shrink-0" aria-hidden="true" />
                  <span>custom script:</span>
                </div>
                <span
                  class="inline-flex items-center gap-1.5 font-mono text-xs font-semibold"
                  :class="isFleetTripped ? 'text-hazard' : 'text-chalk/45'"
                >
                  <span class="size-2 rounded-full" :class="isFleetTripped ? 'bg-hazard pulld-pulse-dot' : 'bg-mint/70'" aria-hidden="true" />
                  {{ isFleetTripped ? '2 open' : '0 tokens' }}
                </span>
              </div>

              <div class="rounded-md border border-white/10 bg-terminal px-3 py-2 flex items-center justify-between gap-2 font-mono text-xs">
                <span class="inline-flex items-center gap-1.5 text-chalk/80 truncate">
                  <UIcon name="i-lucide-lock" class="size-3.5 text-mint shrink-0" aria-hidden="true" />
                  <span class="truncate">tool-secrets: SENTRY, D1</span>
                </span>
                <span class="text-mint shrink-0">runner</span>
              </div>
            </div>

            <!-- 6. pulld monitors run -->
            <div class="p-5 sm:p-6 flex flex-col justify-between gap-4">
              <div class="flex items-center justify-between gap-2">
                <div class="flex items-center gap-2.5 font-mono text-sm font-bold text-chalk">
                  <PulldemonMark :size="18" class="text-hazard shrink-0" />
                  <span>pulld monitors run</span>
                </div>
                <span class="inline-flex items-center gap-1.5 font-mono text-xs font-semibold text-mint">
                  <span class="size-2 rounded-full bg-mint" aria-hidden="true" />
                  wake safe
                </span>
              </div>

              <div class="rounded-md border border-white/10 bg-terminal px-3 py-2 font-mono text-xs flex items-center gap-1.5">
                <span class="text-mint font-bold">$</span>
                <span :class="isFleetTripped ? 'text-hazard' : 'text-mint'" class="truncate">
                  {{ isFleetTripped ? 'dispatched 2 due workflows' : '0 due (interval 24h)' }}
                </span>
                <span class="inline-block w-1.5 h-3.5 bg-mint pulld-caret shrink-0" aria-hidden="true" />
              </div>
            </div>
          </div>

          <div class="border-t border-white/10 bg-bar px-5 py-3.5 flex flex-wrap items-center justify-between gap-3">
            <div class="flex items-center gap-2 font-mono text-xs text-chalk min-w-0 max-w-full">
              <span class="text-mint font-bold select-none shrink-0">$</span>
              <code class="truncate">{{ onboardMonitorsCmd }}</code>
            </div>
            <button
              type="button"
              class="shrink-0 min-h-11 sm:min-h-9 px-3 rounded-md border font-mono text-xs font-semibold cursor-pointer transition-colors"
              :class="monitorsCmdCopied
                ? 'border-mint/50 bg-mint text-obsidian'
                : 'border-white/15 bg-white/[0.04] text-chalk/85 hover:border-white/35 hover:text-white'"
              @click="copyMonitorsCmd()"
            >
              {{ monitorsCmdCopied ? 'Copied' : 'Copy' }}
            </button>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
