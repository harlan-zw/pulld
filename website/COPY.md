# Pulldemon Copy Guide

Canonical user-visible copy for `pulldemon.*`.
`../VISION.md` wins on product claims. `../GLOSSARY.md` wins on product nouns. `COPY.md` wins on surrounding sentences.

## Canonical Assets

| Asset | Exact String | Surface |
| --- | --- | --- |
| Hero H1 | `THE PR REVIEWER YOU OWN.` | Landing hero poster (2 lines) |
| Hero Subhead | `Open source and free on private repos. It runs on your machine.` | Landing hero beside Line 1 |
| Primary CTA | `See a real review` | Hero primary dark pill |
| Secondary CTA | `Try it` | Hero secondary light pill |
| Closing CTA | `Try it on a pull request` | Closing poster |
| Search Description | `Open source AI code review for GitHub pull requests, on your own machine. MIT licensed, and free on private repos.` | Meta description, social cards |
| Quickstart Command | `npx pulldemon review` | Docs, `/raw`. The try section adds the two lines that name a model |
| Self-Host Relay Command | `npx pulldemon relay deploy --dir ./relay --owners <github-login>` | `/raw` |
| Local UI Command | `npx pulldemon ui` | `/raw` |
| Closing Poster H2 | `OWN YOUR PR REVIEWER.` | Pre-footer closing poster |
| Empty Digest | `Cage is quiet. Zero blocked pull requests across {count} repositories.` | CLI digest, empty states |
| Failover Log | `claude returned 429. Handing task attempt to codex.` | Failover simulator, daemon logs |

## Section Headings

- **Real review:** `This is what your team sees.`
- **Try:** `Try it on your own code.`
- **Your code:** `You own the code, the machine and the rules.`
- **Limits:** `What to know before you start.`
- **Price:** `Free. Pay once if you want our name off.`
- **Questions:** `Questions`

## Register Split

| Surface | Register | Rules |
| --- | --- | --- |
| Hero, closing poster, `/raw` | Bold, direct, dry | Verb-first actions; state what, who, and why in two seconds. |
| Home page sections, docs, support, CLI, errors | Plain Speech | Active voice, under 20 words per sentence, zero jokes when explaining trust boundaries. |

## Banned Language & Glossary Guardrails

| Never use | Use instead | Reason |
| --- | --- | --- |
| `Get started`, `Learn more` | Verb-first action (`Try it on a pull request`, `See a real review`, `Read it on GitHub`) | Names the real next step. |
| `Routine` (for a scheduled or event-driven definition) | `monitor` or `workflow` | `GLOSSARY.md` reserves `Monitor` for `monitors.yml@v0`. |
| `worker` (for an LLM runner) | `agent provider` | `GLOSSARY.md` separates scheduling from model execution. |
| `session` (for one execution) | `workflow run` | Provider sessions span multiple turns. |
| `issue` (for code review feedback) | `finding` | Reserve `issue` for GitHub issues. |
| `pipeline` or `Skill` (for a workflow) | `workflow` or `preset` | Agent Skills remain separate opt-in instruction files. |
| plane, lane, daemon, relay internals, `X25519`, `bwrap` on the home page | What it does for the reader. Link to the docs for the parts | A visitor leaves before the benefit. |
| `AI-powered`, `supercharge`, `magic`, `unlock` | Name exact CLIs (`claude`, `codex`, `ollama`) and boundaries (`X25519 E2EE`, `OIDC`, `bwrap`, `Seatbelt`) | Eliminates SaaS slop. |
| Em dashes, hyphens as dashes, `it's not X, it's Y` | Commas, colons, semicolons, or short sentences | Clarity and dyslexia/ADHD readability. |
