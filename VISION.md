# Vision

Pulldemon is the pull request reviewer you own.

After your last push, it answers three questions:

1. Was this exact commit reviewed?
2. Which problems are really fixed?
3. What is left before you merge?

Use this page to decide what to build, what to reject and what we may claim.
[GLOSSARY.md](GLOSSARY.md) names the parts. [website/COPY.md](website/COPY.md) holds the exact public words.

## Who it is for

One person who owns their repositories, public or private.
Agents write most of their code, and they already pay for a Claude or ChatGPT plan.
They decide many merges each week, and they cannot read every line.

They look for us when their review bot runs out of credits, stays silent or says too much.

We do not design for:

- companies that need compliance papers
- GitLab
- reviews of code by strangers on a personal login

## What you own

| You own | What that means |
| --- | --- |
| The machine | Reviews run where you choose, with your own logins. |
| The code | Pulldemon is MIT licensed, and every feature is free. |
| The rules | They are plain files in your repository. |
| What it learns | You can read, change and delete each learned rule. |
| The record | The full report of each pull request is yours, without an account with us. |

The AI model still belongs to its provider, unless you run your own.
A one-time key can remove our name. There is no subscription.

## Where we win

- **Every review arrives.** A finished review always shows. When there is none, we say why.
- **"Fixed" is true.** We say it only after a check on the new commit.
- **One clear answer.** A person understands the comment in ten seconds.

We do not race to find the most bugs. We take care of what happens after a problem is found.

## What belongs

- Reviews of the owner's changes, from the terminal and on a pull request.
- Each problem, from any reviewer, followed until it is fixed or a person rejects it.
- A full report for each pull request, on the owner's machine. The comment gives the answer. The report gives the detail.
- Learning with permission. Pulldemon proposes a rule from what the owner rejects. The rule counts when the owner accepts it into the repository.
- Reviews in the background that respect the limits of the owner's plan.
- The relay, the GitHub App and GitHub Actions, as ways to deliver a review. [Run your own relay](docs/guides/self-host.md) explains them.

Monitors, issue triage and repairs keep working. They do not lead, and they do not grow at the cost of reviews.

## What to reject

**Trust**

- Personal logins, OAuth tokens or provider API keys on a relay or in GitHub secrets.
- Code from a pull request that runs on the owner's machine without a sandbox.
- Repository settings that run any shell command or JavaScript, or an action that is not on the allowlist.
- A workflow or preset that does more than the operator's repository policy allows.
- Text by strangers that can teach a rule, or that reaches a job that can write.

**Honesty**

- "Fixed", "ready" or "no problems" without a check that proves it.
- A learned rule that the owner cannot see, or one that hides a serious problem or a security problem.
- Scores, percentages and inside words in a comment.

**Ownership**

- A hosted dashboard that keeps the owner's code or reviews.
- A feature that needs the paid key, a subscription or a license server that phones home.
- Usage tracking in the product.
- Lock-in to one model or one provider.
- Heavy dependencies, or prompt frameworks that hide what a provider sends and receives.

## What we may claim

| Claim | When |
| --- | --- |
| Open source, free on private repositories, runs on your machine | Always |
| Runs on the Claude or ChatGPT plan you already pay for | Only next to the limits: your own changes, and the systems that we tested |
| Follows every problem until it is fixed | Only after our tests show that no serious problem is wrongly called fixed |
| Learns your rules | Only when a person can see, change and delete each one |

Never claim that we find more bugs than others, that we are the only one, or that your code never leaves your machine.
