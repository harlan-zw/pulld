<script setup lang="ts">
import type { Answer, QuestionId, Report } from '~/workflow-checker/check'
import { EXAMPLE } from '~/workflow-checker/example'
import { ACTION_VERSION, NOT_CHECKED, READ_ON, SOURCES } from '~/workflow-checker/facts'
import AnswerRow from './_AnswerRow.vue'
import CorrectedFile from './_CorrectedFile.vue'

useSeoMeta({
  title: 'Claude Code review workflow checker for GitHub Actions',
  description: 'Paste the GitHub Actions file that runs Claude. See if it runs when a pull request opens, on each push and on drafts, and if its review shows up.',
})
defineOgImage('Page', { title: 'What does your Claude workflow do?' })

const text = ref(EXAMPLE)
const settled = refDebounced(text, 200)
// GitHub's parser is large. A link to this page then costs other pages nothing.
const { checkWorkflow } = await import('~/workflow-checker/check')
const report = shallowRef<Report | { status: 'failed' }>(await checkWorkflow(EXAMPLE))

watch(settled, async (file) => {
  const next = await checkWorkflow(file).catch((error: unknown) => {
    console.error(error)
    return { status: 'failed' as const }
  })
  // A newer paste can be ready first.
  if (file === settled.value)
    report.value = next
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

const QUESTIONS: Record<QuestionId, string> = {
  opened: 'Does Claude run when a pull request opens?',
  pushed: 'Does it run again on a push?',
  draft: 'Does it run on a draft?',
  posted: 'Does the review show up on the pull request?',
}

function markOf({ id, truth }: Answer) {
  return id === 'posted' && truth === 'no' ? 'problem' : truth
}

function listOf(names: string[]): string {
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
}

const MISTAKES = [
  { title: 'The review never shows up', text: 'Anthropic’s review plugin posts only when its prompt has `--comment`. Without it, the run turns green, the review stays in the log, and each push pays for a full review.' },
  { title: 'Clean reviews show up, findings do not', text: 'The action turns on comments on lines only when `claude_args` names that tool.' },
  { title: 'Claude cannot log in to GitHub', text: 'The job needs `id-token: write`, unless you give Claude another GitHub token.' },
  { title: 'A draft never gets its review', text: 'The file skips drafts, but `ready_for_review` is not in its list of types.' },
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
          <template v-else>
            <h2 class="pulld-section-h2 text-[1.75rem]! sm:text-[2.1rem]!">
              <template v-if="report.status === 'checked'">
                {{ report.summary }}
              </template>
              <template v-else-if="report.status === 'refused'">
                GitHub’s rules do not accept {{ report.line ? `line ${report.line}` : 'this file' }}.
              </template>
              <template v-else-if="report.status === 'idle'">
                No new or changed pull request starts this file.
              </template>
              <template v-else-if="report.status === 'no-claude'">
                We do not find Claude’s action here.
              </template>
              <template v-else>
                We could not read this file.
              </template>
            </h2>
            <div v-if="report.status !== 'checked'" class="mt-3 space-y-3 text-lg leading-normal text-ink/85">
              <template v-if="report.status === 'refused'">
                <p>GitHub’s parser says: “{{ report.message }}”.</p>
                <p>Correct that first. We use the <a :href="SOURCES.parser.href" class="font-semibold underline decoration-ink/30 underline-offset-4 hover:text-vermilion-aa">parser that GitHub publishes</a>, version 0.3.62. A new setting can be missing from it.</p>
              </template>
              <p v-else-if="report.status === 'idle'">
                It listens to <PlainText :text="listOf(report.events)" />.
              </p>
              <template v-else-if="report.status === 'no-claude'">
                <p>We read only <PlainText text="`anthropics/claude-code-action`" />, and not scripts, local actions or copies of it.</p>
                <p v-if="report.files.length > 0">
                  Claude can be in a file that this one calls: <PlainText :text="listOf(report.files.map(name => `\`${name}\``))" />. Paste that file instead.
                </p>
              </template>
              <p v-else>
                That is our mistake, not yours. <a href="https://github.com/harlan-zw/pulld/issues" class="font-semibold underline decoration-ink/30 underline-offset-4 hover:text-vermilion-aa">Tell us</a>, but leave out anything secret.
              </p>
            </div>
          </template>
        </div>

        <template v-if="report.status === 'checked'">
          <a v-if="report.correction" href="#corrected" class="pulld-pill-ink mt-4">
            Get the corrected file
            <UIcon name="i-lucide-arrow-down" class="size-4" aria-hidden="true" />
          </a>

          <section class="mt-6" aria-labelledby="answers">
            <h3 id="answers" class="border-b-2 border-ink pb-2 text-lg font-extrabold tracking-tight">
              When your team works on a branch of your repo
            </h3>
            <dl>
              <AnswerRow
                v-for="answer in report.answers"
                :key="answer.id"
                :topic="QUESTIONS[answer.id]"
                :text="answer.text"
                :source="answer.source"
                :mark="markOf(answer)"
              />
            </dl>
          </section>

          <section v-if="report.correction" class="mt-9" aria-labelledby="corrected">
            <h3 id="corrected" class="mb-4 scroll-mt-6 border-b-2 border-ink pb-2 text-lg font-extrabold tracking-tight">
              Corrected file
            </h3>
            <CorrectedFile :correction="report.correction" :original="settled" />
          </section>
        </template>

        <section v-if="report.status === 'checked' || report.status === 'idle'" class="mt-9" aria-labelledby="not-checked">
          <h3 id="not-checked" class="border-b-2 border-ink pb-2 text-lg font-extrabold tracking-tight">
            Not checked in your file
          </h3>
          <dl>
            <div v-for="fact in NOT_CHECKED" :key="fact.topic" class="border-b border-ink/15 py-3">
              <dt class="font-bold">
                {{ fact.topic }}
              </dt>
              <dd class="mt-0.5 leading-normal text-ink/85">
                <PlainText :text="fact.text" />
                <a :href="SOURCES[fact.source].href" class="ml-1.5 text-sm font-semibold text-ink-muted underline decoration-ink/30 underline-offset-4 hover:text-ink">{{ SOURCES[fact.source].title }}</a>
              </dd>
            </div>
          </dl>
          <p class="mt-3 text-sm leading-normal text-ink-muted">
            We read version {{ ACTION_VERSION.slice(1) }} of Claude’s action on {{ READ_ON }}. It changes often.
          </p>
        </section>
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
          <li>Whether your secrets exist, and whether your logins still work. We count on both.</li>
          <li>Whether your runner starts, and whether the steps and jobs before Claude succeed. We count on that too.</li>
          <li>Repository settings, such as who may run workflows.</li>
          <li>How good the reviews are. Claude follows a prompt, and it can still act differently.</li>
        </ul>
      </details>
      <details class="group border-b border-ink/15">
        <summary class="flex min-h-14 cursor-pointer items-center justify-between gap-4 py-3 text-lg font-extrabold tracking-tight">
          Where the rules come from
          <UIcon name="i-lucide-chevron-down" class="size-5 shrink-0 transition-transform group-open:rotate-180" aria-hidden="true" />
        </summary>
        <p class="leading-normal text-ink/85">
          We read these pages on {{ READ_ON }}: version {{ ACTION_VERSION.slice(1) }} of Claude’s action, the review plugin, and GitHub’s docs. GitHub’s own parser reads your file. An answer is “Yes” or “No” only when we know every part that it depends on. Otherwise it is “Perhaps”, and it names the part.
        </p>
        <ul class="columns-1 gap-8 py-3 sm:columns-2">
          <li v-for="source in SOURCES" :key="source.href">
            <a :href="source.href" class="inline-flex min-h-9 items-center font-semibold underline decoration-ink/30 underline-offset-4 hover:text-vermilion-aa">{{ source.title }}</a>
          </li>
        </ul>
        <p class="pb-6 leading-normal text-ink/85">
          The parser is open source. <a href="/third-party-notices.txt" class="font-semibold underline decoration-ink/30 underline-offset-4 hover:text-vermilion-aa">Read its licences</a>.
        </p>
      </details>
    </div>

    <p class="mt-9 max-w-2xl leading-normal text-ink-muted">
      <NuxtLink to="/" class="font-semibold text-ink underline underline-offset-4">Pulldemon</NuxtLink>
      is our own reviewer. It is open source, and you run it yourself. You do not need it for this page.
    </p>
  </div>
</template>
