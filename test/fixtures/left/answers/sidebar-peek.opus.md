<!-- rules: ed8ce278f59b, model: claude-opus-5-5 -->
**6 still there, 1 cannot tell, 3 gone** · [nuxt/ui#7661](https://github.com/nuxt/ui/pull/7661) at `5ee041d`
No review has read the newest commit. The last review is 1 commit behind.

**Still there**
1. `src/runtime/components/Sidebar.vue:262` Escape ends a peek while focus is inside the sidebar, so focus stays on an off-screen control. The handler moves no focus.
2. `docs/app/components/content/examples/sidebar/SidebarPeekExample.vue:43` The toggle reports `aria-expanded="false"` while the peek shows the sidebar. The sidebar shares no peek state with the toggle.
3. `src/runtime/components/Sidebar.vue:213` A pending show checks only that some `id` exists. A changed `id` or a toggle pointed at another sidebar still opens this one. The author declined a watcher on `id`.
4. `src/runtime/components/Sidebar.vue:261` The docs say touch never starts a peek, but `focusin` has no touch filter. A touch that focuses the toggle can still start one.
5. `src/runtime/components/Sidebar.vue:256` If the toggle loses focus and nothing else gets it, a peek started by focus stays open. Nothing listens for `focusout`.
6. `src/runtime/components/Sidebar.vue:223` A toggle focused by a mouse click doesn't keep the peek open when the pointer moves away. `focusHolds` needs `:focus-visible`. The author declined this on purpose.

**Cannot tell**
7. `src/theme/sidebar.ts:7` The peek can cover a toggle placed lower than the header height and block the click on it. Whether it does depends on the app's layout.

**Gone**
- `Sidebar.vue:246` Focus during the hover delay now shows the peek at once: `!pointer` replaces the timer.
- `Sidebar.vue:264` Escape now also cancels a pending show (`peekTimer` is in the check).
- `Sidebar.vue:283` `closeSidebar` now clears the peek, and every slot's `close` calls it.

**Next:** in `src/runtime/components/Sidebar.vue:262`, when Escape ends a peek with focus inside the sidebar, move focus back to the toggle.
