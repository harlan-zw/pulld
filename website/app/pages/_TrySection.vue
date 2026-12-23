<script setup lang="ts">
import { firstReviewCommands, pullRequestCommand, skillCommand, skillPrompt } from '~/quickstart'

const ways = [
  { label: 'My own change', text: 'Run this in a Git repository, with the name of your own model. The result stays in your terminal.' },
  { label: 'A pull request', text: 'Sign in to the GitHub CLI first. It works on public and private repos. Add --post to leave the result as a comment.' },
  { label: 'From my coding agent', text: 'Install the skill in your project. Then paste this into a new chat.' },
] as const
const selected = ref<(typeof ways)[number]>(ways[0])
</script>

<template>
  <section id="try" class="pulld-band-dark scroll-mt-0" aria-labelledby="try-heading">
    <!-- The README on npm still links to this older name. -->
    <span id="first-review" />
    <div class="pulld-wrap grid gap-10 lg:grid-cols-[minmax(0,8fr)_minmax(0,5fr)] lg:gap-16">
      <div class="min-w-0 space-y-6">
        <h2 id="try-heading" class="pulld-section-h2">
          Run your first review.
        </h2>
        <div class="flex flex-wrap gap-2" role="group" aria-label="What to review">
          <button
            v-for="way in ways"
            :key="way.label"
            type="button"
            class="min-h-11 cursor-pointer rounded-full border px-4 font-bold"
            :class="selected.label === way.label ? 'border-hazard bg-hazard text-obsidian' : 'border-chalk/30 hover:border-chalk'"
            :aria-pressed="selected.label === way.label"
            @click="selected = way"
          >
            {{ way.label }}
          </button>
        </div>
        <div class="space-y-4 lg:min-h-44" aria-live="polite">
          <p class="max-w-xl text-lg text-chalk/80">
            {{ selected.text }}
          </p>
          <CommandLine v-if="selected.label === 'My own change'" :text="firstReviewCommands" />
          <CommandLine v-else-if="selected.label === 'A pull request'" :text="pullRequestCommand" />
          <template v-else>
            <CommandLine :text="skillCommand" />
            <CommandLine :text="skillPrompt" prompt />
          </template>
        </div>
      </div>
      <div class="space-y-4 lg:border-l lg:border-chalk/20 lg:pl-10">
        <h3 class="text-xl font-extrabold tracking-tight">
          You need
        </h3>
        <ul class="list-disc space-y-2 pl-5 text-chalk/80 marker:text-hazard">
          <li>Node.js 24 or later</li>
          <li>Linux with Bubblewrap, or Windows with WSL2 and Bubblewrap</li>
          <li>An AI model on your machine, such as one in Ollama</li>
        </ul>
        <NuxtLink to="/docs/first-review/#what-you-need" class="inline-flex min-h-11 items-center gap-1.5 font-bold underline underline-offset-4 hover:text-hazard">
          Set up your model
          <UIcon name="i-lucide-arrow-right" class="size-4" aria-hidden="true" />
        </NuxtLink>
      </div>
    </div>
  </section>
</template>
