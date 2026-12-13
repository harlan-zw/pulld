# Pulldemon Copy Guide

Canonical user-visible copy for `pulldemon.*`.
`../VISION.md` wins on product claims. `../GLOSSARY.md` wins on product nouns. `COPY.md` wins on surrounding sentences.

## Canonical Assets

| Asset | Exact String | Surface |
| --- | --- | --- |
| Hero H1 | `STOP PAYING FOR PR BOTS.` | Landing hero poster (2 lines) |
| Hero Subhead | `Run GitHub PR reviews with your own local claude, codex, or ollama. Sandboxed in bwrap. Zero CI API keys.` | Landing hero beside Line 1 |
| Primary CTA | `Run first review` | Hero primary dark pill |
| Secondary CTA | `See the sandbox` | Hero secondary light pill |
| Install Command | `pnpm add -g pulldemon` | Horizon CLI dock, closing dock, `/raw` |
| Closing Poster H2 | `PULL CLEAN. SHIP SAFE.` | Pre-footer closing poster |
| Empty Digest | `Cage is quiet. Zero blocked pull requests across {count} repositories.` | CLI digest, empty states |
| Failover Log | `claude returned 429. Handing task attempt to codex.` | Failover simulator, daemon logs |

## Section Headings

- **How it works:** `How a PR runs on your machine.`
- **Sandbox:** `Untrusted PRs never touch your host.`
- **Policy:** `Pull requests cannot weaken their own rules.`
- **Providers:** `Use the CLIs you already pay for.` (muted line: `(Skip the per-seat PR bot.)`)
- **Automations:** `Built-in routines. Zero tokens on clean runs.`

## Register Split

| Surface | Register | Rules |
| --- | --- | --- |
| Hero, closing poster, `/raw` | Bold, direct, dry | Verb-first actions; state what, who, and why in two seconds. |
| Sandbox, Policy, FAQ, CLI, errors | Plain Speech | Active voice, under 20 words per sentence, zero jokes when explaining trust boundaries. |

## Banned Language & Glossary Guardrails

| Never use | Use instead | Reason |
| --- | --- | --- |
| `Get started`, `Learn more` | Verb-first action (`Run first review`, `Deploy from GitHub`, `See the sandbox`) | Names the real next step. |
| `worker` (for an LLM runner) | `agent provider` | `GLOSSARY.md` separates scheduling from model execution. |
| `session` (for one execution) | `workflow run` | Provider sessions span multiple turns. |
| `issue` (for code review feedback) | `finding` | Reserve `issue` for GitHub issues. |
| `pipeline` or `Skill` | `workflow` or `preset` | Agent Skills remain separate instruction files. |
| `AI-powered`, `supercharge`, `magic`, `unlock` | Name exact CLIs (`claude`, `codex`, `ollama`) and boundaries (`OIDC`, `bwrap`) | Eliminates SaaS slop. |
| Em dashes, hyphens as dashes, `it's not X, it's Y` | Commas, colons, semicolons, or short sentences | Clarity and dyslexia/ADHD readability. |
