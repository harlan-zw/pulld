<!-- rules: ed8ce278f59b, model: claude-opus-5-5 -->
**7 still there, 2 gone** · [nuxt/ui#7654](https://github.com/nuxt/ui/pull/7654) at `ce281d2`
The last review read `52672a3`, one commit behind the newest.

**Still there**
1. `src/codemod/migrations/page-logos.ts:24` The codemod does not report `::u-page-logos` in Markdown files. The author declined this; the file is unchanged.
2. `src/codemod/migrations/page-logos.ts:71` A static `is="UPageLogos"` on `<component>` is not reported. The author declined this; the file is unchanged.
3. `src/codemod/migrations/page-logos.ts:63` An import from `#ui/components/PageLogos.vue` is not reported, because the path pattern only matches `@nuxt/ui`. The author declined this.
4. `src/codemod/migrations/page-logos.ts:55` `const { UPageLogos } = UI` from a `#components` namespace is not reported. The author declined this.
5. `src/codemod/migrations/page-logos.ts:67` `resolveComponent` with a template literal is not reported, because `isString` only accepts string literals. The author declined this.
6. `docs/app/components/theme-studio/view/ThemeStudioViewLanding.vue:219` The title ignores the Theme Studio heading weight. It still has a fixed `font-semibold` and no `--ui-font-weight-heading`.
7. `docs/content/docs/1.getting-started/3.migration.md:2411` The guide's example title loses the theme's heading font and weight. It still lacks `font-heading` and keeps a fixed `font-semibold`.

**Gone**
- `ThemeStudioViewLanding.vue:219` The title was not a heading. It is an `h2` now.
- `3.migration.md:2411` The guide's title was a `p`. It is an `h2` now, and the note at line 2430 says `h2`.

**Next:** add the heading font and the `--ui-font-weight-heading` weight to the logos title, in the guide at `3.migration.md:2411` and on the landing page at `ThemeStudioViewLanding.vue:219`.
