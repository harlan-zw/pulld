<template>
  <div class="hero-sweep flex flex-col justify-between">
    <SiteHeader />

    <section class="hero-stage-outer relative w-full max-w-[1440px] mx-auto flex flex-col justify-start overflow-hidden">
      <img
        src="/brand/hero-stage.webp"
        alt="Hazard Yellow coiled pipe-cleaner Pulldemon figurine inside a clear Gachapon capsule beside a small retro desktop Gachapon dispenser on a pale stone bench"
        width="1344"
        height="756"
        fetchpriority="high"
        class="hero-bg-photo"
      >

      <div class="poster-lockup relative z-10 flex flex-col items-center pt-4 px-5 md:px-7">
        <div class="poster-row-1 flex items-center justify-center gap-6 lg:gap-9">
          <h1 class="pulld-poster-word poster-giant text-ink">
            THE PR REVIEWER
            <span class="sr-only"> YOU OWN.</span>
          </h1>

          <div class="poster-notch max-w-[380px] flex flex-col gap-3.5">
            <p class="text-[16.5px] font-semibold leading-[1.42] text-ink/90">
              <span class="block">Open source and free on private repos.</span>
              <span class="block">It runs on your machine.</span>
            </p>
            <div class="notch-actions flex flex-wrap items-center gap-2.5">
              <a href="#first-review" class="pulld-pill-ink">
                <span class="size-2 rounded-full bg-mint inline-block" aria-hidden="true" />
                Run first review
              </a>
              <a href="#sandbox" class="pulld-pill-outline">
                See the sandbox
                <UIcon name="i-lucide-arrow-right" class="size-3.5" aria-hidden="true" />
              </a>
            </div>
          </div>
        </div>

        <div class="poster-row-2 mt-3.5">
          <div class="pulld-poster-word poster-giant text-ink" aria-hidden="true">
            YOU OWN.
          </div>
        </div>
      </div>

      <div class="workbench-spacer" aria-hidden="true" />
    </section>
  </div>
</template>

<style scoped>
.hero-sweep {
  background: linear-gradient(90deg, #e1ddd2 0%, #f0ede5 50%, #f0ece3 100%);
}

.hero-stage-outer {
  min-height: clamp(670px, calc(100svh - 128px), 840px);
}

.hero-bg-photo {
  position: absolute;
  left: 50%;
  bottom: 0;
  transform: translateX(-50%);
  width: min(1440px, 100%);
  height: 750px;
  object-fit: cover;
  object-position: center bottom;
  pointer-events: none;
  -webkit-mask-image: linear-gradient(to bottom, transparent 0%, black 18%, black 100%);
  mask-image: linear-gradient(to bottom, transparent 0%, black 18%, black 100%);
}

.poster-giant {
  /* The longest line is 6.2em wide. Shrink it below 375px so that it never touches the edge. */
  font-size: clamp(min(3.4rem, 14.5vw), 8vw, 7.2rem);
  white-space: nowrap;
  /* Rotated glyphs can intercept clicks outside the headline's line box. */
  pointer-events: none;
}

.workbench-spacer {
  min-height: 360px;
}

@media (max-width: 768px) {
  .hero-stage-outer {
    min-height: 0;
  }

  .poster-lockup {
    gap: 4px;
    padding-bottom: 14px;
  }

  .poster-row-1 {
    display: contents;
  }

  .poster-row-1 .poster-giant {
    order: 1;
  }

  .poster-row-2 {
    order: 2;
    margin-top: 2px;
  }

  .poster-notch {
    order: 3;
    align-items: center;
    text-align: center;
    margin-top: 12px;
  }

  .notch-actions {
    justify-content: center;
  }

  .hero-bg-photo {
    position: relative;
    left: auto;
    bottom: auto;
    transform: none;
    width: 100%;
    height: auto;
    aspect-ratio: 16 / 10;
    order: 4;
    -webkit-mask-image: linear-gradient(to bottom, transparent 0%, black 14%, black 100%);
    mask-image: linear-gradient(to bottom, transparent 0%, black 14%, black 100%);
  }

  .workbench-spacer {
    display: none;
  }
}
</style>
