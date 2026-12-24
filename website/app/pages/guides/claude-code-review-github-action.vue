<script setup lang="ts">
import { ACTION_VERSION, LINES, READ_ON, SOURCES } from '~/guides/claude-review'
import CopyBlock from './_CopyBlock.vue'

useSeoMeta({
  title: 'Why does Claude not review my pull request?',
  description: 'Claude’s GitHub Action runs, but no review shows up? Four lines in your workflow file decide it. See what goes wrong, and copy the corrected lines.',
})
defineOgImage('Page', { title: 'Why does Claude not review my pull request?' })

const SYMPTOMS = [
  { id: 'no-review', see: 'The run is green, but there is no review', line: 'prompt' },
  { id: 'no-start', see: 'No run starts, or the run is red', line: 'on and permissions' },
  { id: 'push', see: 'One review, then nothing after a push', line: 'types' },
  { id: 'draft', see: 'A draft never gets its review', line: 'ready_for_review' },
]
</script>

<template>
  <div class="pulld-wrap py-6 sm:py-12">
    <article class="pulld-prose max-w-[46rem]">
      <div>
        <h1>Why does Claude not review my pull request?</h1>
        <p class="text-xl leading-normal">
          Perhaps it did, and nobody can see it. Without <code class="whitespace-nowrap">--comment</code> in your file, Anthropic’s review plugin <a :href="SOURCES.plugin">posts nothing</a>. The log <a :href="SOURCES.hiddenLog">hides the review too</a>.
        </p>
        <p>This page is about Claude’s GitHub Action. Open the file in <code>.github/workflows/</code> that has <code>anthropics/claude-code-action</code>. Then choose what you see.</p>

        <ul class="list-none! border-t border-ink/15 pl-0!">
          <li v-for="symptom in SYMPTOMS" :key="symptom.id" class="mt-0! border-b border-ink/15">
            <a :href="`#${symptom.id}`" class="flex min-h-14 flex-wrap items-center justify-between gap-x-6 py-2.5 leading-snug no-underline!">
              <span class="text-lg font-extrabold tracking-tight underline decoration-hazard decoration-4 underline-offset-4">{{ symptom.see }}</span>
              <span class="font-normal text-ink-muted">{{ symptom.line }}</span>
            </a>
          </li>
        </ul>

        <h2 id="no-review">
          The run is green, but there is no review
        </h2>
        <p>These are the usual causes. Start with the first one.</p>

        <h3><code class="whitespace-nowrap">--comment</code> or the tool in <code>claude_args</code> is missing</h3>
        <p>
          We looked at 126 public files that run Claude on pull requests. 32 use Anthropic’s review plugin, and <code class="whitespace-nowrap">--comment</code> is missing in 16 of those. 4 more do not allow the tool for comments on lines. Claude Code <a :href="SOURCES.quickSetup">did not write either before version 2.1.229</a>. Without <code class="whitespace-nowrap">--comment</code>, each push can cost a full review that nobody sees.
        </p>
        <p>
          Put these two lines in place of yours. Paste them at the start of an empty line, because the copy has the right indent. The second line <a :href="SOURCES.lineComments">lets Claude comment on lines</a>. If your <code>claude_args</code> has other flags, keep them.
        </p>
        <CopyBlock :code="LINES.plugin" label="With Anthropic’s review plugin" />
        <p>
          <strong>Merge this change before you test it.</strong> The pull request that changes the file gets no review.
        </p>

        <h3>The pull request changes the workflow file</h3>
        <p>The action <a :href="SOURCES.changedFile">skips it</a>, and the log says “workflow validation”. The next pull request gets its review.</p>

        <h3>The change is very small</h3>
        <p>The review plugin <a :href="SOURCES.plugin">stops on a trivial change</a> or an automated pull request, and it says nothing. So do not test it with a typo.</p>

        <h3 id="own-prompt">
          Your own prompt does not say how to post
        </h3>
        <p>The action <a :href="SOURCES.modes">posts only what your prompt asks for</a>. So tell Claude how to post, and allow the command.</p>
        <CopyBlock :code="LINES.ownPrompt" label="With a prompt of your own" />

        <h3>There is no <code>prompt</code></h3>
        <p>
          Then <a :href="SOURCES.noPrompt">Claude does nothing</a> on a pull request. It waits until someone <a :href="SOURCES.mentions">mentions <code>@claude</code></a>. Leave that file alone, and add <a href="#whole">the whole file below</a> as a second one. If you add a prompt to it, <a :href="SOURCES.promptOnComment">every such comment runs that prompt</a>, and nobody gets an answer.
        </p>

        <h3>It is a fork, a draft or a second push</h3>
        <p>By default, the action <a :href="SOURCES.forks">skips pull requests from forks</a>. The review plugin <a href="#draft">skips drafts</a>, and it <a href="#push">stops after its first review</a>.</p>

        <h2 id="no-start">
          No run starts, or the run is red
        </h2>
        <p>Compare your file with these lines. The word <code>pull_request</code> starts the run, and <code class="whitespace-nowrap">id-token: write</code> lets Claude log in to GitHub.</p>
        <CopyBlock :code="LINES.start" label="How these lines must look" is-example />
        <p>
          Does your file have <code>github_token</code>? Then it needs <code class="whitespace-nowrap">pull-requests: write</code>, because Claude posts with that token.
        </p>
        <ul>
          <li><strong>No run starts.</strong> Without <code>pull_request</code>, the file waits for something else, often a comment with <code>@claude</code>. Leave it alone, and add <a href="#whole">the whole file below</a>. An <code>if</code> line, a filter for branches or paths, or a <a :href="SOURCES.push">merge conflict</a> can stop a run too.</li>
          <li><strong>The log says “Could not fetch an OIDC token”.</strong> The job has no <a :href="SOURCES.githubLogin"><code>id-token: write</code></a>.</li>
          <li><strong>Claude cannot log in to GitHub for another reason.</strong> Check that the <a :href="SOURCES.manualSetup">Claude GitHub App is installed</a> on this repository.</li>
          <li><strong>A bot or an outsider started the run.</strong> The action <a :href="SOURCES.whoCanStart">refuses both</a>, unless you allow them.</li>
        </ul>

        <h2 id="push">
          One review, then nothing after a push
        </h2>
        <p>
          The word <code>synchronize</code> decides this. It is <a :href="SOURCES.push">GitHub’s word</a> for a push to a pull request. 26 of the 126 files do not have it, so a push starts nothing. Change only the line <code>types</code>, under <code>pull_request</code>.
        </p>
        <CopyBlock :code="LINES.types" label="Start on a push, and when a draft is ready" />
        <p>
          With Anthropic’s review plugin, that is not enough. The plugin <a :href="SOURCES.plugin">stops when Claude has already commented</a>. For a review after each push, use <a href="#own-prompt">a prompt of your own</a>. Every push then uses your plan or your API key.
        </p>

        <h2 id="draft">
          A draft never gets its review
        </h2>
        <p>
          The review plugin <a :href="SOURCES.plugin">skips drafts</a>, and many files skip them with an <code>if</code> line. That works when the line <code>types</code> has <code>ready_for_review</code>, as <a href="#push">the one above</a> does. Of the 46 files that skip drafts with <code>if</code>, 5 do not have it. Then nothing starts when the draft becomes ready.
        </p>

        <h2 id="whole">
          The whole file
        </h2>
        <p>This is <a :href="SOURCES.example">Anthropic’s example</a> with a login for a Claude plan.</p>
        <ol>
          <li>Install the <a :href="SOURCES.manualSetup">Claude GitHub App</a> on the repository.</li>
          <li>Run <a :href="SOURCES.token"><code>claude setup-token</code></a>, and save the token as the secret <code>CLAUDE_CODE_OAUTH_TOKEN</code>.</li>
          <li>Save this file as <code>.github/workflows/claude-code-review.yml</code>, in place of your old review file. With both, you get two reviews.</li>
          <li>Merge it. Then open a pull request with a real change.</li>
        </ol>
        <CopyBlock :code="LINES.whole" label="claude-code-review.yml" />
        <p>To use an API key, replace the line with the token by <code v-text="'anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}'" />.</p>

        <h2 id="more">
          Also good to know
        </h2>
        <ul>
          <li><strong>Two quick pushes.</strong> They start two runs. <a :href="SOURCES.concurrency"><code>concurrency</code></a> can stop the old one.</li>
          <li><strong><code>@beta</code>.</strong> That is an old version. Change it to <code>@v1</code>, and <a :href="SOURCES.migration">rename the old settings</a>.</li>
        </ul>

        <h2 id="method">
          How we know
        </h2>
        <p>
          On {{ READ_ON }} we read the code of Claude’s action, version {{ ACTION_VERSION }}, its review plugin and the docs. We did not run Claude for this page. We checked the lines to copy with <a :href="SOURCES.parser">the parser that GitHub publishes</a>.
        </p>
        <p>The numbers are from a sample of public files. We searched GitHub for several kinds of them. So the numbers show which mistakes happen, and not how common they are everywhere.</p>
        <p>
          We make <NuxtLink to="/">Pulldemon</NuxtLink>, an open source reviewer that runs on your own machine, and you need it for nothing on this page.
        </p>
      </div>
    </article>
  </div>
</template>
