<template>
  <div class="flex min-h-screen flex-col bg-chalk text-ink">
    <SiteHeader />
    <main class="grow">
      <slot />
    </main>
    <SiteFooter />
  </div>
</template>
