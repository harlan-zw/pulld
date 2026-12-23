<!-- rules: ed8ce278f59b, model: claude-opus-5-5 -->
**1 still there, 12 gone** · [nuxt/ui#7642](https://github.com/nuxt/ui/pull/7642) at `0646476`
The last review read `ac84a51`, 1 commit behind the newest.

**Still there**
1. `docs/content/docs/1.getting-started/2.installation/1.nuxt.md:488` The reviewer asked to say `content/` is not scanned when `prose` is `false`, and to tell users to list those components. Line 488 now says the first part. The note at line 506 still doesn't say the second.

**Gone**
- `docs/content/docs/1.getting-started/2.installation/1.nuxt.md:506` and `2.vue.md:936` Warning wording. Both notes now say "even when its CSS is there".
- `docs/content/docs/1.getting-started/3.migration.md:101` Failed write. Now says "Copy those backups back" before running again.
- `docs/content/docs/1.getting-started/3.migration.md:678` Callout exception. "A callout link drops the gradient" is back.
- `docs/content/docs/1.getting-started/3.migration.md:1240` Icon size. The line height must again equal `--ui-control-icon-size-<size>`.
- `docs/content/docs/1.getting-started/3.migration.md:1775` One unsupported option blocks the Table. Now says to move every options prop.
- `docs/content/docs/1.getting-started/3.migration.md:1775` Aliased getters. "Renamed" getters are listed, matching the same-name check in `tanstack-table-v9.ts:59`.
- `docs/content/docs/1.getting-started/3.migration.md:2045` Carousel layout changes. "Watch props or layout for what `select` refreshed" is back.
- `docs/content/docs/1.getting-started/5.theme/2.css-variables.md:608` CommandPalette padding. Line 608 says its items use `py` on every side.
- `docs/content/docs/1.getting-started/5.theme/2.css-variables.md:608` FileUpload exceptions. The `area` padding and file list text are listed as keeping their own classes.
- `docs/content/docs/1.getting-started/5.theme/2.css-variables.md:610` InputDate and InputTime gap. Line 610 says it doesn't read `--ui-control-gap-<size>`.
- `docs/content/docs/4.typography/3.lists-and-tables.md:74` Nesting depth. Now says to line the item up with the text above.
- `docs/content/docs/4.typography/5.code.md:176` Icon lookup order. Now says "from the filename, then its extension", as `CodeIcon.vue:44` does.

**Next:** in the note at `docs/content/docs/1.getting-started/2.installation/1.nuxt.md:506`, tell users with `prose: false` to list the components their `content/` Markdown uses in `componentDetection`. Then ask for a review of `0646476`.
