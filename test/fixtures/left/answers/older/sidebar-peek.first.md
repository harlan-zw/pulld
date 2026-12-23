<!-- rules: a494b86, model: claude-opus-5-5, reviewer names removed -->
**7 still there, 1 cannot tell, 3 gone** · [nuxt/ui#7661](https://github.com/nuxt/ui/pull/7661) at `5ee041d`
The last review read `fba6162`, 1 commit behind the newest.

**Still there**
1. `src/runtime/components/Sidebar.vue:262` Escape pressed while focus is inside a peek collapses the panel and leaves focus on a control that is now off-screen. The keydown handler never moves focus.
2. `src/runtime/components/Sidebar.vue:261` A peek opened by focus stays open when the button loses focus and nothing else takes it. Nothing listens for `focusout`.
3. `docs/app/components/content/examples/sidebar/SidebarPeekExample.vue:43` During a peek the toggle still reports `aria-expanded=false`. The peek state is only in `data-peek` on the sidebar, so the toggle cannot read it.
4. `src/runtime/components/Sidebar.vue:216` If a toggle is pointed from sidebar A to sidebar B during the hover delay, the pending timer still opens A. The timer only checks that `attrs.id` exists.
5. `src/runtime/components/Sidebar.vue:216` If the `id` is changed rather than removed, a pending show still opens. A peek left without an `id` only ends on the next event, which the reviewer did not want. The author declined a watcher.
6. `src/runtime/components/Sidebar.vue:223` A toggle focused by a mouse click does not keep the peek open when the pointer leaves, though line 205 promises "hovered or focused". The author declined this part on purpose.
7. `src/runtime/components/Sidebar.vue:261` The docs say touch never starts a peek, but the `focusin` path does not filter touch. Only `pointerover` (line 254) does.

**Cannot tell**
8. A peek may cover a toggle placed below the header, so the click meant to pin the sidebar lands on the peek. That depends on layout and needs a run.

**Gone**
- `Sidebar.vue:246` Focus during the hover delay now shows the peek at once (`!pointer`).
- `Sidebar.vue:264` Escape also cancels a pending show (it now checks `peekTimer`).
- `Sidebar.vue:283-288` `closeSidebar()` clears the timer and `peeking`.

**Next:** in the Escape handler at `src/runtime/components/Sidebar.vue:262`, move focus back to the toggle when focus is inside the peek, then get a review of `5ee041d`.
