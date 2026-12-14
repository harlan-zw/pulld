<script setup lang="ts">
import { useClipboard } from '@vueuse/core'
import { computed, ref } from 'vue'

type RuntimeKind = 'bwrap' | 'docker'
type ViewMode = 'cage' | 'host'

const runtime = ref<RuntimeKind>('bwrap')
const viewMode = ref<ViewMode>('cage')

const bwrapCode = `bwrap --unshare-pid --unshare-ipc --unshare-uts --die-with-parent --new-session \\
  --ro-bind /usr /usr --ro-bind-try /bin /bin --ro-bind-try /lib /lib --ro-bind-try /lib64 /lib64 \\
  --ro-bind /etc /etc --proc /proc --dev /dev --tmpfs /tmp --tmpfs "$HOME" \\
  --bind-try "$HOME/.claude" "$HOME/.claude" \\
  -- /bin/sh -c 'test ! -e "$HOME/.ssh" && test ! -e "$HOME/.config/gh" && echo "SANDBOX_OK"'`

const dockerCode = `docker run --rm -it --read-only --cap-drop=ALL --security-opt=no-new-privileges \\
  --tmpfs /tmp:rw,noexec,nosuid \\
  --env-file "$HOME/.config/pulld/daemon.env" \\
  -v "$HOME/.config/pulld/profile.yaml:/home/pulld/.config/pulld/profile.yaml:ro" \\
  -v "$HOME/.claude:/home/pulld/.claude" \\
  pulld-daemon:latest pulld start --profile /home/pulld/.config/pulld/profile.yaml`

const displayedCode = computed(() => (runtime.value === 'docker' ? dockerCode : bwrapCode))
const { copy, copied } = useClipboard()

interface HomeEntry {
  name: string
  perms: string
  visibleInCage: boolean
  note: string
  icon?: string
  iconClass?: string
}

const homeEntries: HomeEntry[] = [
  { name: '.claude/', perms: 'drwxr-xr-x', visibleInCage: true, note: 'scoped auth', icon: 'i-simple-icons-claude', iconClass: 'text-brand-claude' },
  { name: 'profile.yaml', perms: '-r--r--r--', visibleInCage: true, note: 'read-only' },
  { name: '.ssh/', perms: 'drwx------', visibleInCage: false, note: 'ENOENT' },
  { name: '.config/gh/', perms: 'drwx------', visibleInCage: false, note: 'ENOENT' },
  { name: '.config/pulld/e2ee.key', perms: '-rw-------', visibleInCage: false, note: 'ENOENT' },
  { name: '.config/pulld/daemon.env', perms: '-rw-------', visibleInCage: false, note: 'ENOENT' },
  { name: 'local-repos/', perms: 'drwxr-xr-x', visibleInCage: false, note: 'ENOENT' },
]

const isCage = computed(() => viewMode.value === 'cage')
</script>

<template>
  <section id="sandbox" class="pulld-band-dark !pt-16 border-t border-white/10">
    <div class="pulld-wrap grid lg:grid-cols-[1fr_1.08fr] gap-10 lg:gap-12 items-center">
      <!-- Left: Asymmetric copy + concise verifiable runtime command -->
      <div class="space-y-6 min-w-0">
        <div class="space-y-3">
          <h2 class="pulld-section-h2 text-chalk">
            Untrusted PRs never touch your host.
          </h2>
          <p class="text-base sm:text-lg leading-relaxed text-chalk/68">
            <code class="font-mono text-[15px] text-chalk">pulld service install</code> isolates every job with per-job <code class="font-mono text-[15px] text-chalk">bwrap</code> on Linux or Seatbelt on macOS. Plane 2 snapshots on <code class="font-mono text-[15px] text-chalk">relay.pulld.dev</code> decrypt only outside the cage with your local <code class="font-mono text-[15px] text-chalk">0600</code> X25519 key.
          </p>
        </div>

        <div class="pulld-instrument">
          <div class="pulld-instrument-bar">
            <div
              class="inline-flex rounded-md bg-white/[0.05] border border-white/10 p-0.5"
              role="tablist"
              aria-label="Sandbox runtime"
            >
              <button
                type="button"
                role="tab"
                :aria-selected="runtime === 'bwrap'"
                class="min-h-11 sm:min-h-8 px-2.5 sm:px-3 rounded-sm font-mono text-xs font-semibold whitespace-nowrap cursor-pointer transition-colors inline-flex items-center gap-1.5"
                :class="runtime === 'bwrap' ? 'bg-chalk text-ink' : 'text-chalk/65 hover:text-chalk'"
                @click="runtime = 'bwrap'"
              >
                <UIcon name="i-simple-icons-linux" class="size-3.5 shrink-0" aria-hidden="true" />
                <span>bwrap</span>
              </button>
              <button
                type="button"
                role="tab"
                :aria-selected="runtime === 'docker'"
                class="min-h-11 sm:min-h-8 px-2.5 sm:px-3 rounded-sm font-mono text-xs font-semibold whitespace-nowrap cursor-pointer transition-colors inline-flex items-center gap-1.5"
                :class="runtime === 'docker' ? 'bg-chalk text-ink' : 'text-chalk/65 hover:text-chalk'"
                @click="runtime = 'docker'"
              >
                <UIcon
                  name="i-simple-icons-docker"
                  class="size-3.5 shrink-0 text-brand-docker"
                  aria-hidden="true"
                />
                <span>Docker</span>
              </button>
            </div>

            <button
              type="button"
              class="min-h-11 sm:min-h-8 px-3 rounded-md border font-mono text-xs font-semibold cursor-pointer transition-colors"
              :class="copied
                ? 'border-mint/50 bg-mint text-obsidian'
                : 'border-white/15 bg-white/[0.04] text-chalk/88 hover:border-white/32 hover:text-white'"
              @click="copy(displayedCode)"
            >
              {{ copied ? 'Copied' : 'Copy' }}
            </button>
          </div>

          <CodeBlock :code="displayedCode" lang="bash" class="!py-4 !px-5 !text-[13px]" />
        </div>
      </div>

      <!-- Right: Interactive $ ls -la ~ X-ray Terminal (Host vs Inside bwrap) -->
      <div
        class="pulld-instrument min-w-0 transition-colors duration-300"
        :class="isCage ? '!border-hazard/55' : ''"
      >
        <div class="pulld-instrument-bar">
          <div class="flex items-center gap-2 font-mono text-[13px]">
            <span class="text-mint font-bold">$</span>
            <span class="text-chalk font-semibold">ls -la ~</span>
          </div>

          <div
            class="inline-flex rounded-md bg-white/[0.05] border border-white/10 p-0.5"
            role="tablist"
            aria-label="Inspect home directory view"
          >
            <button
              type="button"
              role="tab"
              :aria-selected="!isCage"
              class="min-h-11 sm:min-h-8 px-3 rounded-sm font-mono text-xs font-semibold cursor-pointer transition-colors"
              :class="!isCage ? 'bg-chalk text-ink' : 'text-chalk/65 hover:text-chalk'"
              @click="viewMode = 'host'"
            >
              Your host
            </button>
            <button
              type="button"
              role="tab"
              :aria-selected="isCage"
              class="min-h-11 sm:min-h-8 px-3 rounded-sm font-mono text-xs font-semibold cursor-pointer transition-colors inline-flex items-center gap-1.5"
              :class="isCage ? 'bg-hazard text-ink' : 'text-chalk/65 hover:text-chalk'"
              @click="viewMode = 'cage'"
            >
              <PulldemonMark :size="13" />
              <span>Inside bwrap</span>
            </button>
          </div>
        </div>

        <div class="bg-terminal p-5 font-mono text-[13px] space-y-2">
          <div
            v-for="entry in homeEntries"
            :key="entry.name"
            class="flex items-center justify-between gap-3 px-3 py-2 rounded-md border transition-all duration-300"
            :class="isCage && !entry.visibleInCage
              ? 'border-vermilion/25 bg-vermilion/[0.06] text-chalk/38'
              : entry.visibleInCage
                ? 'border-mint/20 bg-mint/[0.05] text-chalk'
                : 'border-white/[0.07] bg-bar text-chalk/82'"
          >
            <div class="flex items-center gap-3 min-w-0">
              <span class="text-chalk/35 hidden sm:inline shrink-0">{{ entry.perms }}</span>
              <span class="inline-flex items-center gap-2 min-w-0">
                <UIcon
                  v-if="entry.icon"
                  :name="entry.icon"
                  class="size-3.5 shrink-0"
                  :class="entry.iconClass"
                  aria-hidden="true"
                />
                <UIcon
                  v-else-if="isCage && !entry.visibleInCage"
                  name="i-lucide-eye-off"
                  class="size-3.5 text-vermilion shrink-0"
                  aria-hidden="true"
                />
                <UIcon
                  v-else
                  name="i-lucide-folder"
                  class="size-3.5 text-chalk/45 shrink-0"
                  aria-hidden="true"
                />
                <span :class="isCage && !entry.visibleInCage ? 'line-through' : 'font-semibold'">
                  ~/{{ entry.name }}
                </span>
              </span>
            </div>

            <span
              class="text-xs shrink-0"
              :class="isCage && !entry.visibleInCage
                ? 'text-vermilion-soft font-semibold'
                : entry.visibleInCage
                  ? 'text-mint'
                  : 'text-chalk/45'"
            >
              {{ isCage ? entry.note : 'on host' }}
            </span>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
