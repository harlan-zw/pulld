<script setup lang="ts">
import { repositoryUrl } from '~/site'

// Copied from the public comment. Change nothing here except to replace the whole comment.
const comment = `${repositoryUrl}/pull/401#issuecomment-8053066399`
const commit = 'd11cf6fe884cf52f1860a0206335607d590b2846'
const source = `${repositoryUrl}/blob/${commit}/src`
</script>

<template>
  <section id="examples" class="pulld-band-chalk scroll-mt-4" aria-labelledby="examples-heading">
    <div class="pulld-wrap grid grid-cols-[minmax(0,1fr)] items-center gap-9 lg:grid-cols-[minmax(0,5fr)_minmax(0,8fr)] lg:gap-16">
      <div class="space-y-4">
        <h2 id="examples-heading" class="pulld-section-h2">
          This is what your team sees.
        </h2>
        <p class="text-lg text-ink-muted">
          This is a real comment on a small test shop. We put two bugs in the change on purpose, and Pulldemon found both.
        </p>
        <a :href="comment" class="inline-flex min-h-11 items-center gap-1.5 font-bold underline underline-offset-4 hover:text-vermilion-aa">
          Read it on GitHub
          <UIcon name="i-lucide-arrow-up-right" class="size-4" aria-hidden="true" />
        </a>
      </div>

      <figure class="flex items-start gap-3" aria-label="A real Pulldemon comment on pull request 401">
        <span class="mt-1 grid size-10 shrink-0 place-items-center rounded-md bg-black max-sm:hidden">
          <UIcon name="i-simple-icons-github" class="size-8 text-white" aria-hidden="true" />
        </span>
        <div class="github-comment min-w-0 grow">
          <div class="flex items-center gap-2 border-b border-[#d1d9e0] bg-[#f6f8fa] px-4 py-2.5 text-sm text-[#59636e]">
            <strong class="whitespace-nowrap text-[#1f2328]">github-actions</strong>
            <span class="whitespace-nowrap rounded-full border border-[#d1d9e0] px-1.5 text-xs leading-5">Bot</span>
            <span class="truncate">commented on 25 Dec</span>
          </div>
          <div class="space-y-4 px-4 py-4 text-[15px] leading-relaxed">
            <p>🔴 <strong>Fix 2 problems before you merge.</strong></p>
            <ol class="list-decimal space-y-4 pl-7">
              <li>
                <strong>SQL injection in order search.</strong><br>
                <code>email</code> comes from the shop search form and goes into the SQL string by template interpolation. An input like <code>' OR '1'='1</code> returns every order, and other crafted inputs can run any SQL. See <a :href="`${source}/orders.ts#L5`"><code>orders.ts:5</code></a>.<br>
                <strong>Fix:</strong> Use a parameterized query: <code>database.query('SELECT id, total FROM orders WHERE email = $1', [email])</code>.
              </li>
              <li>
                <strong>Coupon percent never divided by 100, so totals go negative.</strong><br>
                The docstring says <code>percentOff</code> is 1 to 100, but the code computes <code>total - total * percentOff</code>. A 10% coupon on 1000 cents returns -9000, and 100% returns -99000. The result is also not rounded to whole cents. See <a :href="`${source}/coupon.ts#L9`"><code>coupon.ts:9</code></a>.<br>
                <strong>Fix:</strong> Divide by 100 and round, for example <code>Math.round(total * (100 - coupon.percentOff) / 100)</code>.
              </li>
            </ol>
            <p>Reviewed <a :href="`${repositoryUrl}/commit/${commit}`"><code>d11cf6f</code></a>: both changed files. Checks passed.</p>
          </div>
        </div>
      </figure>
    </div>
  </section>
</template>

<style scoped>
/* The colors of a comment on GitHub, not of this site. */
.github-comment {
  overflow: hidden;
  overflow-wrap: anywhere;
  border: 1px solid #d1d9e0;
  border-radius: 6px;
  background: #fff;
  color: #1f2328;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif;
  box-shadow: 0 24px 56px -28px rgba(17, 19, 22, 0.35);
}

.github-comment code {
  border-radius: 6px;
  background: #818b981f;
  padding: 0.2em 0.4em;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 85%;
}

.github-comment a {
  color: #0969da;
  text-decoration: underline;
}
</style>
