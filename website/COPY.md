# Pulldemon Copy Guide

Canonical user-visible copy for `pulldemon.*`.
`../VISION.md` wins on product claims. `../GLOSSARY.md` wins on product nouns. `COPY.md` wins on surrounding sentences.

## Canonical Assets

| Asset | Exact String | Surface |
| --- | --- | --- |
| Hero H1 | `STOP PAYING FOR PR BOTS.` | Landing hero poster (2 lines) |
| Hero Subhead | `Review changes in your terminal. Use your own agent provider. Connect GitHub when you’re ready.` | Landing hero beside Line 1 |
| Primary CTA | `Run first review` | Hero primary dark pill |
| Secondary CTA | `See the sandbox` | Hero secondary light pill |
| Quickstart Command | `npx pulldemon review` | First review, closing dock, `/raw` |
| Self-Host Relay Command | `npx pulldemon relay deploy --dir ./relay --owners <github-login>` | How it works relay strip, `/raw` |
| Local UI Command | `npx pulldemon ui` | Execution Lanes, `/raw` |
| Closing Poster H2 | `PULL CLEAN. SHIP SAFE.` | Pre-footer closing poster |
| Empty Digest | `Cage is quiet. Zero blocked pull requests across {count} repositories.` | CLI digest, empty states |
| Failover Log | `claude returned 429. Handing task attempt to codex.` | Failover simulator, daemon logs |

## Section Headings

- **First review:** `Review a change before you push.`
- **How it works:** `How a PR runs on your machine.`
- **Sandbox:** `Untrusted PRs never touch your host.`
- **Policy:** `Pull requests cannot weaken their own rules.`
- **Providers:** `Choose your agent provider.`
- **Execution Lanes & Local UI:** `Separate fast reviews from verified patches.`
- **Monitors:** `Built-in monitors. Zero tokens on clean runs.`
- **Compare:** `Local daemon vs hosted PR bots.`
- **License:** `Free under MIT. One optional link.`

## Register Split

| Surface | Register | Rules |
| --- | --- | --- |
| Hero, closing poster, `/raw` | Bold, direct, dry | Verb-first actions; state what, who, and why in two seconds. |
| Sandbox, Policy, Lanes, Monitors, FAQ, CLI, errors | Plain Speech | Active voice, under 20 words per sentence, zero jokes when explaining trust boundaries. |

## Banned Language & Glossary Guardrails

| Never use | Use instead | Reason |
| --- | --- | --- |
| `Get started`, `Learn more` | Verb-first action (`Run first review`, `View on GitHub`, `See the sandbox`) | Names the real next step. |
| `Routine` (for a scheduled or event-driven definition) | `monitor` or `workflow` | `GLOSSARY.md` reserves `Monitor` for `monitors.yml@v0`. |
| `worker` (for an LLM runner) | `agent provider` | `GLOSSARY.md` separates scheduling from model execution. |
| `session` (for one execution) | `workflow run` | Provider sessions span multiple turns. |
| `issue` (for code review feedback) | `finding` | Reserve `issue` for GitHub issues. |
| `pipeline` or `Skill` (for a workflow) | `workflow` or `preset` | Agent Skills remain separate opt-in instruction files. |
| `AI-powered`, `supercharge`, `magic`, `unlock` | Name exact CLIs (`claude`, `codex`, `ollama`) and boundaries (`X25519 E2EE`, `OIDC`, `bwrap`, `Seatbelt`) | Eliminates SaaS slop. |
| Em dashes, hyphens as dashes, `it's not X, it's Y` | Commas, colons, semicolons, or short sentences | Clarity and dyslexia/ADHD readability. |
