<script setup lang="ts">
import type { ProviderId } from './_HeroStage.vue'
import { useClipboard, useIntervalFn } from '@vueuse/core'
import { computed, ref, watch } from 'vue'

type SetupProviderId = ProviderId | 'http'
type TraceMode = 'healthy' | 'failover' | 'sleep'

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
const appCreateCmd = 'pulld app create --relay "$PULLD_RELAY_URL"'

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
    snippet: `claude auth login && pulld doctor
pulld review --base main
pulld init --relay "$PULLD_RELAY_URL"
pulld start`,
  },
  {
    id: 'codex',
    icon: 'i-simple-icons-openai',
    colorClass: 'text-brand-codex',
    label: 'Codex CLI inside bwrap or Seatbelt',
    lang: 'bash',
    snippet: `codex login && pulld doctor
pulld review --base main
pulld init --relay "$PULLD_RELAY_URL"
pulld start`,
  },
  {
    id: 'opencode',
    icon: 'i-simple-icons-opencode',
    colorClass: 'text-brand-opencode',
    label: 'opencode CLI inside bwrap or Seatbelt',
    lang: 'bash',
    snippet: `opencode && pulld doctor
pulld review --base main
pulld init --relay "$PULLD_RELAY_URL"
pulld start`,
  },
  {
    id: 'ollama',
    icon: 'i-simple-icons-ollama',
    colorClass: '',
    label: 'Local Ollama via built-in HTTP agent provider',
    lang: 'bash',
    snippet: `ollama pull qwen2.5-coder:32b
export OLLAMA_HOST="http://127.0.0.1:11434"
export OLLAMA_MODEL="qwen2.5-coder:32b"
pulld doctor && pulld start`,
  },
  {
    id: 'http',
    icon: 'i-lucide-globe',
    colorClass: '',
    label: 'OpenAI-compatible HTTP endpoint',
    lang: 'bash',
    snippet: `export PULLD_HTTP_BASE_URL="https://api.example.com/v1"
export PULLD_HTTP_MODEL="gpt-4.1"
export PULLD_HTTP_API_KEY="$API_KEY"
pulld doctor && pulld start`,
  },
  {
    id: 'agy',
    icon: 'i-simple-icons-googlegemini',
    colorClass: 'text-brand-agy',
    label: 'agy CLI inside bwrap or Seatbelt',
    lang: 'bash',
    snippet: `agy && pulld doctor
pulld review --base main
pulld init --relay "$PULLD_RELAY_URL"
pulld start`,
  },
]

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

const d1Bars = computed(() =>
  isFleetTripped.value
    ? [
        { h: 46, over: false },
        { h: 58, over: false },
        { h: 50, over: false },
        { h: 94, over: true },
        { h: 64, over: false },
      ]
    : [
        { h: 38, over: false },
        { h: 48, over: false },
        { h: 42, over: false },
        { h: 54, over: false },
        { h: 46, over: false },
      ],
)

const { copy: copySnippet, copied: snippetCopied } = useClipboard()
const { copy: copyAppCreate, copied: appCreateCopied } = useClipboard({ source: appCreateCmd })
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
                <span class="text-mint font-semibold">✓ pnpm check exited 0 (0 findings)</span>
              </div>
            </template>

            <template v-else-if="traceMode === 'failover'">
              <div
                class="flex gap-3 transition-opacity duration-300"
                :class="failoverBeat >= 2 ? 'opacity-100' : 'opacity-30'"
              >
                <span class="text-chalk/35 select-none shrink-0">14:02:05</span>
                <span class="text-hazard font-semibold">⚠ claude returned 429. Handing task attempt to codex.</span>
              </div>
              <div
                class="flex gap-3 transition-opacity duration-300"
                :class="failoverBeat >= 3 ? 'opacity-100' : 'opacity-30'"
              >
                <span class="text-chalk/35 select-none shrink-0">14:02:21</span>
                <span class="text-mint font-semibold">✓ codex finished SQLite #418 (0 findings)</span>
              </div>
            </template>

            <template v-else>
              <div class="flex gap-3">
                <span class="text-chalk/35 select-none shrink-0">02:14:01</span>
                <span class="text-hazard font-semibold">⚠ Local daemon offline. Routing read-only review via PULLD_FALLBACK_API_KEY.</span>
              </div>
              <div class="flex gap-3">
                <span class="text-chalk/35 select-none shrink-0">02:14:15</span>
                <span class="text-mint font-semibold">✓ Completed via Worker sleep fallback (anthropic, 1/20 hourly budget)</span>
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
                  class="shrink-0 min-h-9 px-3 rounded-md border font-mono text-xs font-semibold cursor-pointer transition-colors"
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
              <code class="truncate font-semibold">{{ appCreateCmd }}</code>
            </div>

            <div class="flex items-center gap-3 shrink-0">
              <button
                type="button"
                class="min-h-9 px-3 rounded-md border border-ink/18 bg-white hover:border-ink/45 font-mono text-xs font-bold text-ink cursor-pointer transition-colors"
                @click="copyAppCreate()"
              >
                {{ appCreateCopied ? 'Copied' : 'Copy' }}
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
                href="https://github.com/harlan-zw/pulld#set-up-a-private-github-app-plane-1"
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

      <!-- Built-in Routines: ONE Unified Hairline Hardware Rack -->
      <div id="automations" class="pt-14 border-t border-white/10 space-y-7">
        <div class="flex flex-wrap items-end justify-between gap-5">
          <div class="max-w-2xl space-y-2">
            <h3 class="text-2xl sm:text-3xl font-extrabold tracking-tight text-chalk text-balance">
              Built-in routines. Zero tokens on clean runs.
            </h3>
            <p class="text-base leading-relaxed text-chalk/68">
              Pre-flight gates run free in GitHub Actions and keep tool secrets off your machine.
            </p>
          </div>

          <div
            class="inline-flex rounded-md bg-white/[0.05] border border-white/10 p-0.5"
            role="tablist"
            aria-label="Fleet pre-flight state"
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
        <div class="pulld-instrument grid sm:grid-cols-2 lg:grid-cols-3 bg-panel">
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

          <!-- 2. sentry -->
          <div class="p-5 sm:p-6 border-b border-white/10 lg:border-r flex flex-col justify-between gap-4">
            <div class="flex items-center justify-between gap-2">
              <div class="flex items-center gap-2.5 font-mono text-sm font-bold text-chalk">
                <UIcon name="i-simple-icons-sentry" class="size-4.5 text-brand-sentry shrink-0" aria-hidden="true" />
                <span>sentry</span>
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
                <span class="truncate">SENTRY_AUTH_TOKEN</span>
              </span>
              <span class="text-mint shrink-0">runner</span>
            </div>
          </div>

          <!-- 3. seo + vitals -->
          <div class="p-5 sm:p-6 border-b border-white/10 sm:border-r lg:border-r-0 flex flex-col justify-between gap-4">
            <div class="flex items-center justify-between gap-2">
              <div class="flex items-center gap-2.5 font-mono text-sm font-bold text-chalk">
                <UIcon name="i-simple-icons-lighthouse" class="size-4.5 text-brand-lighthouse shrink-0" aria-hidden="true" />
                <span>seo + vitals</span>
              </div>
              <span
                class="inline-flex items-center gap-1.5 font-mono text-xs font-semibold"
                :class="isFleetTripped ? 'text-hazard' : 'text-chalk/45'"
              >
                <span class="size-2 rounded-full" :class="isFleetTripped ? 'bg-hazard pulld-pulse-dot' : 'bg-mint/70'" aria-hidden="true" />
                {{ isFleetTripped ? 'Wakes' : '0 tokens' }}
              </span>
            </div>

            <div class="grid grid-cols-3 gap-2 font-mono text-xs">
              <div
                class="rounded-md border px-2.5 py-1.5 transition-colors"
                :class="isFleetTripped ? 'border-vermilion/50 bg-vermilion/14' : 'border-white/10 bg-terminal'"
              >
                <div class="text-chalk/45">LCP</div>
                <div class="font-bold" :class="isFleetTripped ? 'text-vermilion-soft' : 'text-mint'">
                  {{ isFleetTripped ? '3.4s' : '1.7s' }}
                </div>
              </div>
              <div class="rounded-md border border-white/10 bg-terminal px-2.5 py-1.5">
                <div class="text-chalk/45">INP</div>
                <div class="font-bold text-mint">88ms</div>
              </div>
              <div class="rounded-md border border-white/10 bg-terminal px-2.5 py-1.5">
                <div class="text-chalk/45">CLS</div>
                <div class="font-bold text-mint">0.02</div>
              </div>
            </div>
          </div>

          <!-- 4. deps -->
          <div class="p-5 sm:p-6 border-b lg:border-b-0 border-white/10 lg:border-r flex flex-col justify-between gap-4">
            <div class="flex items-center justify-between gap-2">
              <div class="flex items-center gap-2.5 font-mono text-sm font-bold text-chalk">
                <UIcon name="i-simple-icons-pnpm" class="size-4.5 text-brand-pnpm shrink-0" aria-hidden="true" />
                <span>deps</span>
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
              <div class="rounded-md border border-dashed border-white/12 bg-terminal/50 px-3 py-1.5 flex items-center justify-between text-chalk/48 ml-3">
                <span>majors stacked</span>
                <span>{{ isFleetTripped ? 'PR #2' : '0' }}</span>
              </div>
            </div>
          </div>

          <!-- 5. d1 + perf -->
          <div class="p-5 sm:p-6 border-b sm:border-b-0 border-white/10 sm:border-r flex flex-col justify-between gap-4">
            <div class="flex items-center justify-between gap-2">
              <div class="flex items-center gap-2.5 font-mono text-sm font-bold text-chalk">
                <UIcon name="i-simple-icons-cloudflare" class="size-4.5 text-brand-cloudflare shrink-0" aria-hidden="true" />
                <span>d1 + perf</span>
              </div>
              <span
                class="inline-flex items-center gap-1.5 font-mono text-xs font-semibold"
                :class="isFleetTripped ? 'text-hazard' : 'text-chalk/45'"
              >
                <span class="size-2 rounded-full" :class="isFleetTripped ? 'bg-hazard pulld-pulse-dot' : 'bg-mint/70'" aria-hidden="true" />
                {{ isFleetTripped ? 'over budget' : '0 tokens' }}
              </span>
            </div>

            <div class="relative h-12 flex items-end gap-2 pt-2.5" aria-hidden="true">
              <div class="absolute inset-x-0 top-3 border-t border-dashed border-hazard/55" />
              <div
                v-for="(bar, i) in d1Bars"
                :key="i"
                class="flex-1 rounded-t-sm border transition-all duration-300"
                :class="bar.over
                  ? 'bg-hazard/45 border-hazard'
                  : 'bg-mint/35 border-mint/50'"
                :style="{ height: `${bar.h}%` }"
              />
            </div>
          </div>

          <!-- 6. pulld digest -->
          <div class="p-5 sm:p-6 flex flex-col justify-between gap-4">
            <div class="flex items-center justify-between gap-2">
              <div class="flex items-center gap-2.5 font-mono text-sm font-bold text-chalk">
                <PulldemonMark :size="18" class="text-hazard shrink-0" />
                <span>pulld digest</span>
              </div>
              <span class="inline-flex items-center gap-1.5 font-mono text-xs font-semibold text-mint">
                <span class="size-2 rounded-full bg-mint" aria-hidden="true" />
                0 LLM
              </span>
            </div>

            <div class="rounded-md border border-white/10 bg-terminal px-3 py-2 font-mono text-xs flex items-center gap-1.5">
              <span class="text-mint font-bold">$</span>
              <span :class="isFleetTripped ? 'text-hazard' : 'text-mint'" class="truncate">
                {{ isFleetTripped ? '5 woke (8 repos)' : '0 blocked (8 repos)' }}
              </span>
              <span class="inline-block w-1.5 h-3.5 bg-mint pulld-caret shrink-0" aria-hidden="true" />
            </div>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
