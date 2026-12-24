<script setup lang="ts">
import { localModelCommands, leftCommand, pluginCommand, pullRequestCommand, reviewCommand, skillCommand, skillPrompt } from '~/quickstart'
import LeftAnswer from './_LeftAnswer.vue'
import TryNeeds from './_TryNeeds.vue'

const plan = {
  needs: ['Claude Code, signed in with your own plan', 'Node.js 24 or later', 'Linux with Bubblewrap, a Mac, or Windows with WSL2 and Bubblewrap'],
  guide: { label: 'Set up your first review', to: '/docs/first-review/' },
}
const ways = [
  { id: 'change', label: 'Review my change', text: 'Run this in a Git repository. It runs Claude Code on the plan you already pay for. The result stays in your terminal.', ...plan },
  {
    id: 'left',
    label: 'See what is left on a pull request',
    text: 'Start with the comments you already have. Ask Claude Code which problems still happen on the newest commit.',
    needs: ['Claude Code', 'Git and the GitHub CLI, signed in with gh auth login', 'Node.js 20 or later', 'Linux or a Mac'],
    guide: { label: 'Read about the plugin', to: '/docs/claude-code-plugin/' },
  },
  {
    id: 'model',
    label: 'Use my own model',
    text: 'Run this in a Git repository, with the name of your own model. Your code stays on your machine.',
    needs: ['A model on your machine, such as one in Ollama', 'Node.js 24 or later', 'Linux with Bubblewrap, a Mac, or Windows with WSL2 and Bubblewrap'],
    guide: { label: 'Set up your model', to: '/docs/first-review/#use-a-model-on-your-machine' },
  },
  { id: 'pull-request', label: 'Review a pull request', text: 'Sign in to the GitHub CLI first. It works on pull requests that you opened from a branch of the same repository, public or private. Add --post to leave the result as a comment.', needs: [...plan.needs, 'The GitHub CLI, signed in with gh auth login'], guide: { label: 'Review a pull request', to: '/docs/review-a-pull-request/' } },
  { id: 'agent', label: 'Ask my coding agent', text: 'Install the skill in your project. Then paste this into a new chat.', ...plan },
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
      <div class="grid grid-cols-[minmax(0,1fr)] gap-10 lg:grid-cols-2 lg:gap-16" aria-live="polite">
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
          <CommandLine v-else-if="selected.id === 'model'" :text="localModelCommands" />
          <template v-else>
            <template v-if="selected.id === 'agent'">
              <CommandLine :text="skillCommand" />
              <CommandLine :text="skillPrompt" prompt />
            </template>
            <CommandLine v-else :text="selected.id === 'change' ? reviewCommand : pullRequestCommand" />
            <p class="text-chalk/80">
              Claude Code sends the change and the files it opens to Anthropic, under your account. We receive nothing.
            </p>
          </template>
          <TryNeeds v-if="selected.id === 'left'" :needs="selected.needs" :guide="selected.guide" class="pt-3" />
        </div>
        <LeftAnswer v-if="selected.id === 'left'" />
        <TryNeeds v-else :needs="selected.needs" :guide="selected.guide" class="lg:border-l lg:border-chalk/20 lg:pl-16" />
      </div>
    </div>
  </section>
</template>
