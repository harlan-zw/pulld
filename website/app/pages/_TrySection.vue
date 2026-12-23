<script setup lang="ts">
import { firstReviewCommands, leftCommand, pluginCommand, pullRequestCommand, skillCommand, skillPrompt } from '~/quickstart'
import LeftAnswer from './_LeftAnswer.vue'

const review = {
  needs: ['Node.js 24 or later', 'Linux with Bubblewrap, or Windows with WSL2 and Bubblewrap', 'An AI model on your machine, such as one in Ollama'],
  guide: { label: 'Set up your model', to: '/docs/first-review/#what-you-need' },
}
const ways = [
  {
    id: 'left',
    label: 'See what is left on a pull request',
    text: 'Start with the comments you already have. Ask Claude Code which problems still happen on the newest commit.',
    needs: ['Claude Code', 'Git and the GitHub CLI, signed in with gh auth login', 'Node.js 20 or later', 'Linux or a Mac'],
    guide: { label: 'Read about the plugin', to: '/docs/claude-code-plugin/' },
  },
  { id: 'change', label: 'Review my change', text: 'Run this in a Git repository, with the name of your own model. The result stays in your terminal.', ...review },
  { id: 'pull-request', label: 'Review a pull request', text: 'Set up your model and sign in to the GitHub CLI first. It works on public and private repos. Add --post to leave the result as a comment.', ...review },
  { id: 'agent', label: 'Ask my coding agent', text: 'Install the skill in your project. Then paste this into a new chat.', ...review },
] as const
const selected = ref<(typeof ways)[number]>(ways[0])
</script>

<template>
  <section id="try" class="pulld-band-dark scroll-mt-0" aria-labelledby="try-heading">
    <!-- The README on npm still links to this older name. -->
    <span id="first-review" />
    <div class="pulld-wrap space-y-8">
      <h2 id="try-heading" class="pulld-section-h2">
        Try it on your own code.
      </h2>
      <div class="flex flex-wrap gap-2" role="group" aria-label="What to try">
        <button
          v-for="way in ways"
          :key="way.id"
          type="button"
          class="min-h-11 cursor-pointer rounded-full border px-4 font-bold"
          :class="selected.id === way.id ? 'border-hazard bg-hazard text-obsidian' : 'border-chalk/30 hover:border-chalk'"
          :aria-pressed="selected.id === way.id"
          @click="selected = way"
        >
          {{ way.label }}
        </button>
      </div>
      <div class="grid grid-cols-[minmax(0,1fr)] gap-10 lg:min-h-96 lg:grid-cols-2 lg:gap-16" aria-live="polite">
        <div class="space-y-5">
          <p class="max-w-xl text-lg text-chalk/80">
            {{ selected.text }}
          </p>
          <template v-if="selected.id === 'left'">
            <CommandLine :text="pluginCommand" />
            <p class="text-chalk/80">
              Then open Claude Code in your repository. Type this, with the number of your pull request.
            </p>
            <CommandLine :text="leftCommand" prompt />
            <p class="text-chalk/80">
              Claude Code sends the comments and the code to Anthropic, under your account. We receive nothing.
            </p>
          </template>
          <CommandLine v-else-if="selected.id === 'change'" :text="firstReviewCommands" />
          <CommandLine v-else-if="selected.id === 'pull-request'" :text="pullRequestCommand" />
          <template v-else>
            <CommandLine :text="skillCommand" />
            <CommandLine :text="skillPrompt" prompt />
          </template>
          <div class="space-y-3 pt-3">
            <h3 class="text-xl font-extrabold tracking-tight">
              You need
            </h3>
            <ul class="list-disc space-y-1.5 pl-5 text-chalk/80 marker:text-hazard">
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
        <LeftAnswer v-if="selected.id === 'left'" />
      </div>
    </div>
  </section>
</template>
