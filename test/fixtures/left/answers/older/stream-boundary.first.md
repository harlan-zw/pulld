<!-- rules: a494b86, model: claude-opus-5-5, reviewer names removed -->
**4 still there, 1 gone** · [unjs/unhead#1146](https://github.com/unjs/unhead/pull/1146) at `23e965e`
Only a code scanner has read the newest commit. The last reviews read `da0e50f`, 4 commits behind.

**Still there**
1. `packages/unhead/src/stream/patchBoundary.ts:2` A comment closed by `--!>` or `<!-->` is never seen as closed. Line 50 only clears on `-->`, so all later patches and body tags can be dropped.
2. `packages/unhead/src/stream/server.ts:556` A patch can still land inside an SVG `title` attribute value. Quotes are escaped, but with a nonce, `nonce="…"` (line 134) ends the app's value and breaks its markup.
3. `packages/unhead/src/stream/patchBoundary.ts:2` A patch inside SVG CDATA becomes text and the head update is lost. The scanner has no CDATA token, and the author declined to fix this.
4. `packages/unhead/src/stream/patchBoundary.ts:52` A patch inside `<template>` never runs, so the update is lost. Nothing tracks open templates.

**Gone**
- `packages/unhead/src/stream/patchBoundary.ts:23` A large split script stopped all later updates. The cap was removed, and an 11-character tail now finds `</script>`.

**Next:** make the scanner treat `--!>` and `<!-->` as comment ends in `packages/unhead/src/stream/patchBoundary.ts:2`.
