<script setup lang="ts">
const repo = 'https://github.com/harlan-zw/pulld'
const examples = [
  {
    pr: 160,
    comment: '4911346084',
    commit: '7fea7f1938c4150a39fa705b7aadd89c3a774c19',
    title: 'The workflow ignored the encryption key.',
    finding: 'The docs promised encrypted snapshots. The reusable GitHub Actions workflow never passed the public key.',
    fix: 'The workflow now passes PULLD_PUBLIC_KEY to the action.',
  },
  {
    pr: 172,
    comment: '4925303799',
    commit: '0365413bb90a10ddb047977dbf5008f118fbb58e',
    title: 'The review requested changes. The check passed.',
    finding: 'After a retry, an empty list of findings let the check pass despite a request for changes.',
    fix: 'A request for changes now blocks the check even when the list is empty.',
  },
  {
    pr: 173,
    comment: '4928249197',
    commit: 'fd14aa6b17eb3a40cc05305fbd84dad55244714c',
    title: 'A comment hid a conflicting verdict.',
    finding: 'An older daemon could return a clean review and a second verdict inside a comment. The webhook published the clean result.',
    fix: 'The webhook now checks every proposal before publishing any of them.',
  },
] as const
const selected = ref<(typeof examples)[number]>(examples[0])
</script>

<template>
  <article id="examples" class="pulld-instrument pulld-instrument-light-shadow text-chalk lg:self-start lg:mt-32" aria-label="Review examples">
    <header class="pulld-instrument-bar">
      <span class="inline-flex items-center gap-2 font-bold">
        <UIcon name="i-simple-icons-github" class="size-5" aria-hidden="true" />
        Real reviews
      </span>
      <div role="group" aria-label="Choose a pull request" class="flex gap-1">
        <button
          v-for="example in examples"
          :key="example.pr"
          type="button"
          class="min-h-11 px-2 sm:px-3 font-mono text-sm font-bold rounded-full cursor-pointer hover:underline underline-offset-4"
          :aria-pressed="selected.pr === example.pr"
          :class="selected.pr === example.pr ? 'bg-hazard text-obsidian' : 'text-chalk'"
          @click="selected = example"
        >
          #{{ example.pr }}
        </button>
      </div>
    </header>
    <div class="p-5 sm:p-7" aria-live="polite" aria-atomic="true">
      <h3 class="text-2xl leading-tight tracking-tight font-extrabold text-balance">
        {{ selected.title }}
      </h3>
      <p class="mt-2 text-base text-chalk/80">{{ selected.finding }}</p>
      <a
        :href="`${repo}/pull/${selected.pr}#discussion_r${selected.comment}`"
        class="inline-flex items-center gap-1 min-h-11 text-sm font-bold underline underline-offset-4 hover:text-mint"
      >
        Read the finding on GitHub
        <UIcon name="i-lucide-arrow-up-right" class="size-4" aria-hidden="true" />
      </a>
      <div class="mt-2 border-t border-chalk/15 pt-2">
        <a
          :href="`${repo}/commit/${selected.commit}`"
          class="inline-flex items-center gap-2 min-h-11 font-mono text-sm font-bold text-mint hover:underline underline-offset-4"
        >
          <UIcon name="i-lucide-circle-check" class="size-5" aria-hidden="true" />
          Fixed in {{ selected.commit.slice(0, 7) }}
        </a>
        <p class="text-chalk/80">{{ selected.fix }}</p>
      </div>
    </div>
  </article>
</template>
