<template>
  <div class="pulld-wrap flex flex-col items-center py-14 text-center">
    <img src="/brand/state-blocked-blend.webp" alt="" width="428" height="358" class="pulld-mascot-melt w-60">
    <h1 class="pulld-poster-word mt-4 text-[clamp(3rem,9vw,6rem)]">
      Page not found.
    </h1>
    <div class="mt-9 flex flex-wrap justify-center gap-3">
      <NuxtLink to="/" class="pulld-pill-ink">
        Go to the home page
      </NuxtLink>
      <NuxtLink to="/docs/" class="pulld-pill-outline">
        Read the docs
      </NuxtLink>
    </div>
  </div>
</template>
