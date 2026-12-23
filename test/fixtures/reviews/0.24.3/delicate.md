<!-- pulld:overview:pr-165 -->
<!-- pulld:reviewed-sha:83c4e47b24c810b4d6f21b4330a995250ec125b7 -->
<!-- pulld:reviewed-base-sha:cab38be03565471df1e24cdc09e07fd10c7e25f8 -->
<!-- pulld:reviewed-base:main -->
⚪ **Delicate** · protected path · 2 follow-ups · V75

No blocking issues found in [`83c4e47`](https://github.com/harlan-zw/pulld/commit/83c4e47b24c810b4d6f21b4330a995250ec125b7).

Needs human review: `.github/workflows/pulld.yml` is a protected path.

The supplied snapshot omits the changed action bundle, so I could review only the source changes.

<details><summary><b>2 follow-ups</b> · none block merge</summary>

**In this change.**

- `medium · 95%` Failed comment reads leave finished reviews stuck on Reviewing · [`action.ts:2940`](https://github.com/harlan-zw/pulld/blob/83c4e47b24c810b4d6f21b4330a995250ec125b7/src/action.ts#L2940)
  Fix: Fall back to the PR comment list and verify the run marker before editing.
  - [ ] Fix <!-- pulld:action:fix:22e882215c10c7f9390166ad57995827dbe606a69d3a852f31b8b0016a23a308 -->
  - [ ] File issue <!-- pulld:action:file-issue:22e882215c10c7f9390166ad57995827dbe606a69d3a852f31b8b0016a23a308 -->
  - [ ] Dismiss <!-- pulld:action:dismiss:22e882215c10c7f9390166ad57995827dbe606a69d3a852f31b8b0016a23a308 -->

**Not matched to the diff.**

- `medium · 97%` Security pass accepts incomplete runtime coverage · [`state.ts:372`](https://github.com/harlan-zw/pulld/blob/83c4e47b24c810b4d6f21b4330a995250ec125b7/src/action/state.ts#L372)
  Fix: Require a verified bundle match before accepting the security pass for a changed action bundle.
  - [ ] Fix <!-- pulld:action:fix:16d86e9e3aec829a7b494accd5a02101fcab919362e5a4fd443c831dc1854ad9 -->
  - [ ] File issue <!-- pulld:action:file-issue:16d86e9e3aec829a7b494accd5a02101fcab919362e5a4fd443c831dc1854ad9 -->
  - [ ] Dismiss <!-- pulld:action:dismiss:16d86e9e3aec829a7b494accd5a02101fcab919362e5a4fd443c831dc1854ad9 -->

</details>

<details><summary>Score breakdown</summary>

- **Value:** `V75` (solid · impact 76 · craft 82 · proof 62 · vision Aligned · scope Focused)
- **Risk floor:** `Sensitive` · ease 2/5 (`.github/workflows/pulld.yml` is a protected path)
- **Config:** preset `balanced` · `codex` (`gpt-6.2-sol`)
- **Logs:** [View CI run](https://github.com/harlan-zw/pulld/actions/runs/49449769788)

</details>

<sub>pulld automated review · `codex` · `gpt-6.2-sol` · [run logs](https://github.com/harlan-zw/pulld/actions/runs/49449769788) · [AI policy](https://harlanzw.com/blog/ai-in-open-source) · `@pulld review` · `@pulld repair` · a person merges</sub>
<sub>Reviewed locally via <a href="https://pulld.dev">pulldemon</a></sub>
