<script setup lang="ts">
import { READ_ON, REVIEWERS } from '~/compare/reviewers'

useSeoMeta({
  title: 'Greptile and CodeRabbit alternatives you can run yourself',
  description: 'Seven AI code reviewers for your own machine or your own GitHub Actions. What each one needs, what it costs, and when to stay with Greptile or CodeRabbit.',
})
defineOgImage('Page', { title: 'Code review bots you can run yourself' })

const COLUMNS = [
  { key: 'runsOn', label: 'Runs on' },
  { key: 'model', label: 'AI' },
  { key: 'newPush', label: 'Reviews a new push' },
  { key: 'price', label: 'Licence and price' },
] as const
</script>

<template>
  <div class="pulld-wrap py-6 sm:py-12">
    <div class="pulld-prose max-w-[46rem]">
      <div>
        <h1>Greptile and CodeRabbit alternatives you can run yourself</h1>
        <p>We make Pulldemon, the last tool on this page. It is early, so it comes last.</p>
        <h2 id="choose">
          Which one fits you
        </h2>
      </div>
    </div>

    <dl class="mt-6 max-w-[62rem] border-t border-ink/15">
      <div v-for="reviewer in REVIEWERS" :key="reviewer.id" class="grid gap-x-10 gap-y-1 border-b border-ink/15 py-4 md:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)] md:items-baseline">
        <dt class="text-lg leading-snug">
          {{ reviewer.bestFor }}
        </dt>
        <dd>
          <a :href="`#${reviewer.id}`" class="inline-flex min-h-11 items-center gap-1.5 text-lg font-extrabold tracking-tight underline decoration-hazard decoration-4 underline-offset-4 hover:decoration-ink md:min-h-0">{{ reviewer.name }}</a>
        </dd>
      </div>
    </dl>

    <h2 id="facts" class="mt-14 text-[1.6rem] font-extrabold tracking-[-0.03em]">
      Side by side
    </h2>
    <p class="mt-2 max-w-[46rem] text-lg leading-normal text-ink-muted">
      From their docs, read on {{ READ_ON }}. Each fact links to its page.
    </p>
    <table class="mt-5 block w-full text-left lg:table">
      <thead class="hidden lg:table-header-group">
        <tr class="border-b-2 border-ink">
          <th scope="col" class="w-[17%] py-3 pr-6 font-extrabold">
            Tool
          </th>
          <th v-for="column in COLUMNS" :key="column.key" scope="col" class="py-3 pr-6 font-extrabold">
            {{ column.label }}
          </th>
        </tr>
      </thead>
      <tbody class="block lg:table-row-group">
        <tr v-for="reviewer in REVIEWERS" :key="reviewer.id" class="block border-b border-ink/15 py-5 lg:table-row lg:py-0">
          <th scope="row" class="block pr-6 text-lg leading-snug font-extrabold tracking-tight lg:table-cell lg:py-4 lg:align-top lg:text-base">
            {{ reviewer.name }}
          </th>
          <td v-for="column in COLUMNS" :key="column.key" class="mt-2 grid grid-cols-[7.5rem_minmax(0,1fr)] gap-x-4 leading-snug lg:mt-0 lg:table-cell lg:py-4 lg:pr-6 lg:align-top">
            <span class="text-ink-muted lg:hidden" aria-hidden="true">{{ column.label }}</span>
            <a :href="reviewer[column.key].href" class="underline decoration-ink/30 underline-offset-4 hover:decoration-ink">{{ reviewer[column.key].text }}</a>
          </td>
        </tr>
      </tbody>
    </table>

    <div class="pulld-prose mt-14 max-w-[46rem]">
      <div>
        <h2 id="stay">
          When to stay with Greptile or CodeRabbit
        </h2>
        <p>
          Stay when you want somebody else to run it. With every tool on this page, you own the setup, the updates and the strange failures.
        </p>
        <ul>
          <li>
            <strong>CodeRabbit</strong> reviews public repos for free. Private repos start at US$1 for a review of up to 25 files.
            <a href="https://www.coderabbit.ai/pricing">CodeRabbit prices</a>
          </li>
          <li>
            <strong>Greptile</strong> gives a new account 100 free credits. Then a base review costs one credit, which is US$1. It is free for open source projects that qualify.
            <a href="https://www.greptile.com/pricing">Greptile prices</a>
          </li>
          <li>Both let large companies host the product themselves, on their Enterprise plans.</li>
        </ul>
        <p>We read both price pages on {{ READ_ON }}. Prices change, so check them before you decide.</p>
      </div>
    </div>

    <section v-for="reviewer in REVIEWERS" :id="reviewer.id" :key="reviewer.id" class="mt-12 max-w-[46rem] scroll-mt-6 border-t-2 border-ink pt-5">
      <h2 class="text-[1.6rem] leading-tight font-extrabold tracking-[-0.03em]">
        <a :href="reviewer.href" class="hover:underline underline-offset-4">{{ reviewer.name }}</a>
      </h2>
      <p class="mt-3 text-[17px] leading-relaxed">
        <PlainText :text="reviewer.about" />
      </p>
      <dl class="mt-4 space-y-3 text-[17px] leading-relaxed">
        <div>
          <dt class="font-extrabold">
            What we ran
          </dt>
          <dd><PlainText :text="reviewer.ranHere" /></dd>
        </div>
        <div>
          <dt class="font-extrabold">
            Choose another if
          </dt>
          <dd><PlainText :text="reviewer.lookElsewhere" /></dd>
        </div>
      </dl>
      <NuxtLink v-if="reviewer.id === 'claude-action'" to="/tools/claude-review-workflow-checker/" class="pulld-pill-outline mt-5">
        Check your Claude workflow file
      </NuxtLink>
      <NuxtLink v-if="reviewer.id === 'pulldemon'" to="/docs/first-review/" class="pulld-pill-outline mt-5">
        Run your first review
      </NuxtLink>
    </section>

    <div class="pulld-prose mt-14 max-w-[46rem]">
      <div>
        <h2 id="method">
          How we tested
        </h2>
        <p>
          On {{ READ_ON }} we installed each tool that works without an account, on Linux. Each one had an empty home folder and a small repo with one bug. It had no AI login and no key.
        </p>
        <p>
          <strong>No AI model reviewed any code in this test.</strong> So this page does not say which tool finds more bugs. To learn that, run two of them on your last pull request and compare.
        </p>
        <p>
          Did we get something wrong about your tool? <a href="https://github.com/harlan-zw/pulld/issues">Tell us</a>, and we will correct it.
        </p>
      </div>
    </div>
  </div>
</template>
