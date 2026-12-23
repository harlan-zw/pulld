<!-- rules: a494b86, model: claude-opus-5-5, reviewer names removed -->
**7 still there, 2 gone** · [nuxt/ui#7654](https://github.com/nuxt/ui/pull/7654) at `ce281d2`
The last review read `52672a3`, 1 commit behind the newest.

**Still there**
1. `docs/content/docs/1.getting-started/3.migration.md:2411` The guide's title drops the theme's heading font and weight. It still uses a fixed `font-semibold`, with no `font-heading` and no `--ui-font-weight-heading`.
2. `docs/app/components/theme-studio/view/ThemeStudioViewLanding.vue:219` The Theme Studio heading-weight control doesn't change this title. It still uses a fixed `font-semibold` instead of `--ui-font-weight-heading`.
3. `src/codemod/migrations/page-logos.ts:17` `::u-page-logos` in Markdown files gets no report. The author declined: no other removal scans Markdown (MDC) content yet.
4. `src/codemod/migrations/page-logos.ts:62` `import Logos from '#ui/components/PageLogos.vue'` gets no report. The author declined: that import path isn't documented.
5. `src/codemod/migrations/page-logos.ts:48` `const { UPageLogos } = UI` from a `#components` namespace gets no report. The author declined it as rare.
6. `src/codemod/migrations/page-logos.ts:67` ``resolveComponent(`UPageLogos`)`` with a template literal gets no report, because `isString` only accepts plain strings. The author declined it as rare.
7. `src/codemod/migrations/page-logos.ts:65` A static `is="UPageLogos"` on `<component>` gets no report. The author declined it as rare.

**Gone**
- `ThemeStudioViewLanding.vue:219` The title is a paragraph, not a heading. It is now an `h2`.
- `3.migration.md:2411` The guide's title is a paragraph, not a heading. It is now an `h2`, and the note on line 2430 now says `h2`.

**Next:** in both docs titles, replace the fixed `font-semibold` with `font-heading` and the `--ui-font-weight-heading` weight. Then ask for a review of `ce281d2`.
