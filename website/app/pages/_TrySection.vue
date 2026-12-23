<script setup lang="ts">
import { leftCommand, pluginCommand, pullRequestCommand, reviewCommand, skillCommand, skillPrompt } from '~/quickstart'

const review = {
  needs: ['Node.js 24 or later', 'Linux with Bubblewrap, or Windows with WSL2 and Bubblewrap', 'Claude Code, signed in with your own plan, or a model on your machine'],
  guide: { label: 'Set up your first review', to: '/docs/first-review/#what-you-need' },
}
const plugin = {
  needs: ['Claude Code', 'The GitHub CLI', 'Node.js 20 or later'],
  guide: { label: 'Read about the plugin', to: '/docs/claude-code-plugin/' },
}
const ways = [
  { label: 'My own change', text: 'Run this in a Git repository. It runs Claude Code on the plan you already pay for. The result stays in your terminal.', ...review },
  { label: 'A pull request', text: 'Sign in to the GitHub CLI first. It works on your own pull requests, on public and private repos. Add --post to leave the result as a comment.', ...review },
  { label: 'From my coding agent', text: 'Install the skill in your project. Then paste this into a new chat.', ...review },
  { label: 'Before I merge', text: 'Install the Claude Code plugin. Then ask what is left. It checks every review comment against the newest commit, from people and bots.', ...plugin },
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
          Run a review in one command.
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
          <CommandLine v-if="selected.label === 'My own change'" :text="reviewCommand" />
          <CommandLine v-else-if="selected.label === 'A pull request'" :text="pullRequestCommand" />
          <template v-else-if="selected.label === 'Before I merge'">
            <CommandLine :text="pluginCommand" />
            <CommandLine :text="leftCommand" prompt />
          </template>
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
          <li v-for="need in selected.needs" :key="need">
            {{ need }}
          </li>
        </ul>
        <NuxtLink :to="selected.guide.to" class="inline-flex min-h-11 items-center gap-1.5 font-bold underline underline-offset-4 hover:text-hazard">
          {{ selected.guide.label }}
          <UIcon name="i-lucide-arrow-right" class="size-4" aria-hidden="true" />
        </NuxtLink>
      </div>
    </div>
  </section>
</template>
