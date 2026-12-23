<script setup lang="ts">
const parties = [
  { name: 'Your machine', gets: 'Runs the review in a sandbox, on a copy of your files.' },
  { name: 'Your AI provider', gets: 'Receives the change and the files it opens. With a model on your machine, nobody receives them.' },
  { name: 'GitHub', gets: 'Receives one comment, and only if you ask for it.' },
  { name: 'Us', gets: 'Nothing. No code, no login and no usage data.' },
]
</script>

<template>
  <section id="your-code" class="pulld-band-chalk scroll-mt-4" aria-labelledby="your-code-heading">
    <div class="pulld-wrap space-y-10">
      <div class="max-w-3xl space-y-4">
        <h2 id="your-code-heading" class="pulld-section-h2">
          You own the code, the machine and the rules.
        </h2>
        <p class="text-lg text-ink-muted">
          The AI model still belongs to its provider. This is who receives what when you review from your terminal.
        </p>
      </div>
      <dl class="grid border-t-2 border-ink sm:grid-cols-2 lg:grid-cols-4">
        <div v-for="party in parties" :key="party.name" class="border-b border-ink/15 py-5 sm:pr-8 lg:border-b-0">
          <dt class="text-xl font-extrabold tracking-tight">
            {{ party.name }}
          </dt>
          <dd class="mt-2 text-ink-muted">
            {{ party.gets }}
          </dd>
        </div>
      </dl>
      <p class="max-w-3xl text-ink-muted">
        Automatic reviews are different. They pass through a relay. It cannot open your files, but it can read the findings, which may quote your code.
        <NuxtLink to="/docs/where-your-code-goes/" class="font-bold text-ink underline underline-offset-4 hover:text-vermilion-aa">See what each party receives</NuxtLink>
      </p>
    </div>
  </section>
</template>
