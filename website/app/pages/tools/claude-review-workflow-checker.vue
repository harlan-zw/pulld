<script setup lang="ts">
import type { MomentAnswer } from '~/workflow-checker/moments'
import type { SetupAnswer } from '~/workflow-checker/setup'
import { checkWorkflow } from '~/workflow-checker/check'
import { EXAMPLE } from '~/workflow-checker/example'
import { CHECKED_ON, SOURCES } from '~/workflow-checker/sources'
import AnswerRow from './_AnswerRow.vue'
import CorrectedFile from './_CorrectedFile.vue'

useSeoMeta({
  title: 'Claude Code review workflow checker for GitHub Actions',
  description: 'Paste the GitHub Actions file that runs Claude. See if it reviews once or on every push, what happens with forks and drafts, and who pays. Get a corrected file.',
})
defineOgImage('Page', { title: 'What does your Claude workflow do?' })

const text = ref(EXAMPLE)
const settled = refDebounced(text, 200)
const report = computed(() => checkWorkflow(settled.value))
/** Problems that need a decision, so the corrected file still has them. */
const unsolved = computed(() => {
  const corrected = report.value.status === 'checked' && report.value.correction ? checkWorkflow(report.value.correction.text) : undefined
  return corrected?.status === 'checked' ? corrected.setup.filter(({ level }) => level === 'broken').map(({ topic }) => topic.toLowerCase()).join(', ') : ''
})
const isExample = computed(() => settled.value === EXAMPLE)
const input = useTemplateRef('input')

/** A paste then replaces the example. */
function selectExample() {
  if (text.value === EXAMPLE)
    input.value?.select()
}

function startOver() {
  text.value = ''
  input.value?.focus()
}

function momentMark({ outcome, isGap }: MomentAnswer) {
  if (isGap)
    return 'change'
  return outcome === 'runs' ? 'yes' : outcome === 'maybe' ? 'unknown' : 'no'
}

function setupMark({ level }: SetupAnswer) {
  return level === 'good' ? 'yes' : level
}

const PROBLEMS = {
  'commented-out': 'Every line in this file is a comment, so it does nothing.',
  'not-a-workflow': 'This does not look like a GitHub Actions workflow. We need the whole file, with `on:` and `jobs:`.',
  'no-claude': 'We found no step that runs Claude in this file. If a script or a local action starts Claude, we cannot see it.',
}

const MISTAKES = [
  { title: 'The review never shows up', text: 'Anthropic’s review plugin posts only when its prompt has `--comment`. Without it, the run turns green and the review stays in the log.' },
  { title: 'Clean reviews show up, findings do not', text: 'The action turns on comments on lines only when `claude_args` names that tool.' },
  { title: 'Claude cannot log in to GitHub', text: 'The job needs `id-token: write`, unless you give Claude another GitHub token.' },
  { title: 'A draft never gets its review', text: 'The file skips drafts, but `ready_for_review` is not in its list of types.' },
  { title: 'One updated comment does not work', text: '`use_sticky_comment` needs `track_progress: true`. Without it, the action ignores the setting.' },
  { title: 'Old settings do nothing', text: '`direct_prompt`, `model` and `max_turns` were settings of the beta. Version 1 ignores them.' },
]
</script>

<template>
  <div class="pulld-wrap py-6 sm:py-10">
    <h1 class="pulld-section-h2 max-w-3xl">
      Claude review workflow checker
    </h1>
    <p class="mt-3 max-w-2xl text-lg leading-normal text-ink-muted">
      Paste the GitHub Actions file that runs Claude. See what it will do, and what it will not. Your file stays in this browser tab.
    </p>

    <div class="mt-7 grid gap-x-12 gap-y-9 lg:grid-cols-2">
      <div class="min-w-0 lg:sticky lg:top-6 lg:self-start">
        <div class="pulld-instrument">
          <div class="pulld-instrument-bar flex-nowrap! text-chalk">
            <label for="workflow" class="font-bold">{{ isExample ? 'Anthropic’s example. Paste yours here.' : 'Your workflow file' }}</label>
            <button
              v-if="text"
              type="button"
              class="min-h-11 shrink-0 cursor-pointer rounded-full border border-white/20 px-5 text-sm font-bold hover:border-white/50"
              @click="startOver"
            >
              Clear
            </button>
            <button
              v-else
              type="button"
              class="min-h-11 shrink-0 cursor-pointer rounded-full border border-white/20 px-5 text-sm font-bold hover:border-white/50"
              @click="text = EXAMPLE"
            >
              Show the example
            </button>
          </div>
          <textarea
            id="workflow"
            ref="input"
            v-model="text"
            class="block h-72 w-full resize-y bg-terminal p-5 font-mono text-base leading-relaxed text-code outline-offset-[-4px] placeholder:text-code/50 sm:text-sm lg:h-[36rem]"
            wrap="off"
            autocapitalize="off"
            autocomplete="off"
            spellcheck="false"
            placeholder=".github/workflows/claude-code-review.yml"
            @focus="selectExample"
          />
        </div>
      </div>

      <div class="min-w-0">
        <div aria-live="polite">
          <p v-if="report.status === 'empty'" class="text-lg text-ink-muted">
            Paste a file to see the answer.
          </p>
          <p v-else-if="report.status === 'invalid'" class="text-xl font-extrabold tracking-tight">
            This file has a mistake{{ report.line ? ` on line ${report.line}` : '' }}, so GitHub does not run it. <PlainText :text="report.message" />
          </p>
          <p v-else-if="report.status === 'elsewhere'" class="text-xl font-extrabold tracking-tight">
            This file calls <PlainText :text="`\`${report.file}\``" />. Paste that file to see what Claude does.
          </p>
          <p v-else-if="report.status !== 'checked'" class="text-xl font-extrabold tracking-tight">
            <PlainText :text="PROBLEMS[report.status]" />
          </p>
          <h2 v-else class="pulld-section-h2 text-[1.75rem]! sm:text-[2.1rem]!">
            <PlainText :text="report.summary" />
          </h2>
        </div>

        <template v-if="report.status === 'checked'">
          <a v-if="report.correction" href="#corrected" class="pulld-pill-ink mt-4">
            Get the corrected file
            <UIcon name="i-lucide-arrow-down" class="size-4" aria-hidden="true" />
          </a>

          <section v-if="report.moments" class="mt-6" aria-labelledby="moments">
            <h3 id="moments" class="border-b-2 border-ink pb-2 text-lg font-extrabold tracking-tight">
              What happens
            </h3>
            <dl>
              <AnswerRow
                v-for="moment in report.moments"
                :key="moment.id"
                :topic="moment.question"
                :text="moment.text"
                :source="moment.source"
                :mark="momentMark(moment)"
              />
              <AnswerRow
                v-if="report.followUp"
                topic="Does Claude check that a problem is fixed?"
                :text="report.followUp.text"
                :source="report.followUp.source"
                :mark="report.followUp.isGap ? 'change' : 'unknown'"
              />
            </dl>
          </section>

          <section class="mt-9" aria-labelledby="setup">
            <h3 id="setup" class="border-b-2 border-ink pb-2 text-lg font-extrabold tracking-tight">
              How it is set up
            </h3>
            <dl>
              <AnswerRow
                v-for="answer in report.setup"
                :key="answer.id"
                :topic="answer.topic"
                :text="answer.text"
                :source="answer.source"
                :mark="setupMark(answer)"
              />
            </dl>
          </section>

          <section v-if="report.correction" class="mt-9" aria-labelledby="corrected">
            <h3 id="corrected" class="mb-4 scroll-mt-6 border-b-2 border-ink pb-2 text-lg font-extrabold tracking-tight">
              Corrected file
            </h3>
            <CorrectedFile :correction="report.correction" :original="settled" />
            <p v-if="unsolved" class="mt-4 leading-normal font-bold">
              Still yours to fix: {{ unsolved }}.
            </p>
            <p v-else class="mt-4 leading-normal text-ink-muted">
              We change only what the file gets wrong. When Claude runs, and what it looks for, stays your choice.
            </p>
          </section>
        </template>
      </div>
    </div>

    <div class="mt-14 max-w-3xl border-t border-ink/15">
      <details class="group border-b border-ink/15">
        <summary class="flex min-h-14 cursor-pointer items-center justify-between gap-4 py-3 text-lg font-extrabold tracking-tight">
          Common mistakes
          <UIcon name="i-lucide-chevron-down" class="size-5 shrink-0 transition-transform group-open:rotate-180" aria-hidden="true" />
        </summary>
        <dl class="space-y-4 pb-6">
          <div v-for="mistake in MISTAKES" :key="mistake.title">
            <dt class="font-bold">
              {{ mistake.title }}
            </dt>
            <dd class="mt-0.5 leading-normal text-ink/85">
              <PlainText :text="mistake.text" />
            </dd>
          </div>
        </dl>
      </details>
      <details class="group border-b border-ink/15">
        <summary class="flex min-h-14 cursor-pointer items-center justify-between gap-4 py-3 text-lg font-extrabold tracking-tight">
          What this cannot see
          <UIcon name="i-lucide-chevron-down" class="size-5 shrink-0 transition-transform group-open:rotate-180" aria-hidden="true" />
        </summary>
        <ul class="list-disc space-y-2 pb-6 pl-5 leading-normal text-ink/85 marker:text-ink-muted">
          <li>Whether your secrets exist, and whether they still work.</li>
          <li>Repository settings, such as who may run workflows.</li>
          <li>Prompts, scripts and rules in other files.</li>
          <li>How good the reviews are. Claude follows a prompt, and it can still act differently.</li>
        </ul>
      </details>
      <details class="group border-b border-ink/15">
        <summary class="flex min-h-14 cursor-pointer items-center justify-between gap-4 py-3 text-lg font-extrabold tracking-tight">
          Where the rules come from
          <UIcon name="i-lucide-chevron-down" class="size-5 shrink-0 transition-transform group-open:rotate-180" aria-hidden="true" />
        </summary>
        <p class="leading-normal text-ink/85">
          We read these pages on {{ CHECKED_ON }}. Then we ran the checker on 352 public workflow files and compared it with the code that GitHub publishes for <a href="https://github.com/actions/languageservices" class="font-semibold underline decoration-ink/30 underline-offset-4 hover:text-vermilion-aa">reading workflow files</a>. When a file leaves something open, the answer is “Perhaps”, with the reason.
        </p>
        <ul class="columns-1 gap-8 pt-3 pb-6 sm:columns-2">
          <li v-for="source in SOURCES" :key="source.href">
            <a :href="source.href" class="inline-flex min-h-9 items-center font-semibold underline decoration-ink/30 underline-offset-4 hover:text-vermilion-aa">{{ source.title }}</a>
          </li>
        </ul>
      </details>
    </div>

    <p class="mt-9 max-w-2xl leading-normal text-ink-muted">
      <NuxtLink to="/" class="font-semibold text-ink underline underline-offset-4">Pulldemon</NuxtLink>
      is our own reviewer. It is open source, and you run it yourself. You do not need it for this page.
      <NuxtLink to="/compare/self-hosted-code-review/" class="font-semibold text-ink underline underline-offset-4">
        See the other reviewers
      </NuxtLink>
    </p>
  </div>
</template>
