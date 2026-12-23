<!-- rules: a494b86, model: claude-opus-5-5, reviewer names removed -->
**1 still there, 12 gone** · [nuxt/ui#7642](https://github.com/nuxt/ui/pull/7642) at `0646476`
No review has read this commit. The last review read `ac84a51`, 1 commit behind.

**Still there**
1. `docs/content/docs/1.getting-started/2.installation/1.nuxt.md:506` Line 488 now says `content/` is not scanned when `prose` is `false`. But the note at line 506 still doesn't tell users to list those components in `componentDetection`.

**Gone**
- `1.nuxt.md:506`, `2.vue.md:936` Both notes now say the warning appears "even when its CSS is there".
- `3.migration.md:101` Now says "Copy those backups back" before running again.
- `3.migration.md:1775` Says every options prop of that Table stays in place.
- `3.migration.md:1775` Renamed getters are now in the list to move by hand.
- `3.migration.md:678` "A callout link drops the gradient" is back.
- `3.migration.md:1240` The note again keeps the line height equal to `--ui-control-icon-size-<size>`.
- `3.migration.md:2045` "Watch props or layout for what `select` refreshed" is back.
- `2.css-variables.md:608` CommandPalette items use `py` on every side again.
- `2.css-variables.md:608` The FileUpload `area` padding and file list text exceptions are back.
- `2.css-variables.md:610` InputDate and InputTime "don't read `--ui-control-gap-<size>`".
- `3.lists-and-tables.md:74` Now says to line the item up with the text of the one above.
- `5.code.md:176` Icons come "from the filename, then its extension".

**Next:** add to the note at `1.nuxt.md:506` that components used only in layer `content/` Markdown must be listed in `componentDetection` when `prose` is `false`. Then get commit `0646476` reviewed.
