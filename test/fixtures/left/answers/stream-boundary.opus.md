<!-- rules: ed8ce278f59b, model: claude-opus-5-5 -->
**4 still there, 1 gone** · [unjs/unhead#1146](https://github.com/unjs/unhead/pull/1146) at `23e965e`

**Still there**
1. `packages/unhead/src/stream/patchBoundary.ts:52` Text-element rules still ignore the namespace, so in `<svg><title>` the scanner trusts a `</title>` inside an `alt` value. The patch lands in the attribute. The "no quotes" fix fails with a nonce: `server.ts:556` writes `nonce="…"`, which ends the attribute and shows the script as text.
2. `packages/unhead/src/stream/patchBoundary.ts:2` A comment that ends with `--!>` is never seen as closed. Every later patch waits, and at the end `wrapStream` skips the patch and the streamed body tags (`server.ts:610`).
3. `packages/unhead/src/stream/patchBoundary.ts:52` A patch can still go inside `<template>`. Nothing tracks templates, and `renderStreamUpdates` clears the entries, so the head update is lost.
4. `packages/unhead/src/stream/patchBoundary.ts:2` A patch can still go inside SVG CDATA, where it turns into text. The author declined this because it only loses one head update.

**Gone**
- `packages/unhead/src/stream/patchBoundary.ts:23` A large split script no longer blocks later updates. The size cap is removed, and state is now carried in an 11-character tail.

**Next:** stop patches from landing inside SVG/MathML `title`/`style`. Or check that the `nonce="…"` quotes in `server.ts:556` cannot end an app attribute.
