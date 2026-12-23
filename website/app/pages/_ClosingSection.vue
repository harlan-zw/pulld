<script setup lang="ts">
import { firstReviewCommands } from '~/quickstart'
</script>

<template>
  <section class="pulld-band-chalk !pb-0">
    <div class="pulld-wrap flex flex-col items-center gap-8 text-center">
      <h2 class="pulld-poster-word text-[clamp(2.7rem,8.4vw,6.8rem)] text-ink">
        Own your PR reviewer.
      </h2>
      <div class="w-full max-w-lg text-left">
        <CommandLine :text="firstReviewCommands" />
      </div>
      <img
        src="/brand/state-verified-blend.webp"
        alt=""
        width="428"
        height="358"
        loading="lazy"
        decoding="async"
        class="pulld-mascot-melt -mb-3 w-64 select-none sm:w-76"
      >
    </div>
  </section>
</template>
