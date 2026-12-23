<template>
  <section class="pulld-band-chalk !pt-0" aria-labelledby="know-heading">
    <div class="pulld-wrap grid items-center gap-8 md:grid-cols-[minmax(0,1fr)_18rem] lg:gap-16">
      <div class="space-y-5">
        <h2 id="know-heading" class="pulld-section-h2">
          What to know before you start.
        </h2>
        <ul class="max-w-2xl divide-y divide-ink/15 border-y border-ink/15 text-lg">
          <li class="py-3.5">It can miss a bug, and it does not run your tests.</li>
          <li class="py-3.5">It reviews only while your machine is on.</li>
          <li class="py-3.5">It does not approve or merge, unless you turn that on.</li>
          <li class="py-3.5">Reviews do not work on a Mac yet. The Claude Code plugin does.</li>
        </ul>
        <NuxtLink to="/docs/limits-and-failures/" class="inline-flex min-h-11 items-center font-bold underline underline-offset-4 hover:text-vermilion-aa">
          See all limits
        </NuxtLink>
      </div>
      <img
        src="/brand/state-blocked-blend.webp"
        alt=""
        width="428"
        height="358"
        loading="lazy"
        class="pulld-mascot-melt mx-auto w-56 md:w-full"
      >
    </div>
  </section>
</template>
