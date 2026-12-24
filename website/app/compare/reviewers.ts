/** Facts about each reviewer. Every fact has the page it came from. All pages were read on 24 December 2026. */
export const READ_ON = '24 December 2026'

export interface Fact {
  text: string
  href: string
}

export interface Reviewer {
  id: string
  name: string
  href: string
  /** For the short answer at the top. */
  bestFor: string
  about: string
  ranHere: string
  lookElsewhere: string
  runsOn: Fact
  model: Fact
  newPush: Fact
  price: Fact
}

const CLAUDE_DOCS = 'https://code.claude.com/docs/en/github-actions'

export const REVIEWERS: Reviewer[] = [
  {
    id: 'claude-action',
    name: 'Claude’s own GitHub Action',
    href: 'https://github.com/anthropics/claude-code-action',
    bestFor: 'You pay for Claude, and one review for each pull request is enough.',
    about: 'Anthropic’s own workflow. Type `/install-github-app` in Claude Code, and it writes the file for you. For many small teams this is all you need, and you can stop reading here. Did you make the file with a version before 2.1.229? Add `--comment` and the `claude_args` line from Anthropic’s example, or its findings do not show up.',
    ranHere: 'Nothing. It needs a Claude login. We read its docs, its source and its review instructions.',
    lookElsewhere: 'You want a check after every push. The ready-made review stops once Claude has commented, so you need a prompt of your own.',
    runsOn: { text: 'Your GitHub Actions', href: CLAUDE_DOCS },
    model: { text: 'Claude plan or API key', href: `${CLAUDE_DOCS}#manual-setup` },
    newPush: { text: 'Not with the ready-made review', href: `${CLAUDE_DOCS}#run-a-skill` },
    price: { text: 'MIT. Uses your plan and your Actions minutes', href: `${CLAUDE_DOCS}#manage-costs` },
  },
  {
    id: 'pullfrog',
    name: 'Pullfrog',
    href: 'https://github.com/pullfrog/pullfrog',
    bestFor: 'You want a review on every push, and no machine of your own to look after.',
    about: 'A GitHub App with a web console. The work runs in your GitHub Actions, on Claude Code, Codex or OpenCode. After a push it mostly reads the new changes. It can also fix failed checks and merge conflicts.',
    ranHere: 'We installed version 0.1.199 and read its commands. We stopped there, because setup needs a GitHub App and an account.',
    lookElsewhere: 'You do not want to sign in to a console, or give another GitHub App access to your code.',
    runsOn: { text: 'Your GitHub Actions, set up from their console', href: 'https://pullfrog.com/docs/getting-started' },
    model: { text: 'Claude, ChatGPT, Grok and other plans, or an API key', href: 'https://github.com/pullfrog/pullfrog#runs-on-the-subscription-you-already-pay-for' },
    newPush: { text: 'Yes, mostly the new changes', href: 'https://pullfrog.com/docs/pr-reviews' },
    price: { text: 'MIT. Free for personal accounts and open source. US$30 a month for an organization’s private repos', href: 'https://github.com/pullfrog/pullfrog#pricing' },
  },
  {
    id: 'roborev',
    name: 'roborev',
    href: 'https://github.com/kenn-io/roborev',
    bestFor: 'You want problems found on each commit, before there is a pull request.',
    about: 'A small program on your machine. It reviews every commit in the background with the coding agent you already have, and shows the result in your terminal or browser. It can also watch GitHub and comment on pull requests.',
    ranHere: 'We installed version 0.80.0 and ran `roborev init` in a small repo. The next commit started it. With no agent installed, it said so and did not block the commit. With its built-in test agent, the review went through from start to end.',
    lookElsewhere: 'You only care about pull requests. Its main job is commits.',
    runsOn: { text: 'Your machine', href: 'https://github.com/kenn-io/roborev#what-you-can-do' },
    model: { text: 'The agent you have, such as Claude Code or Codex', href: 'https://github.com/kenn-io/roborev#what-you-can-do' },
    newPush: { text: 'Yes, every commit', href: 'https://github.com/kenn-io/roborev#how-it-works' },
    price: { text: 'MIT', href: 'https://github.com/kenn-io/roborev/blob/main/LICENSE' },
  },
  {
    id: 'opencodereview',
    name: 'OpenCodeReview, by BridgLabs',
    href: 'https://github.com/BridgLabs/opencodereview',
    bestFor: 'You want pull request reviews from your own machine, on an AI plan you already have.',
    about: 'A web app that you run with Docker, or with Podman on Linux. It watches the repos you pick, reviews each pull request in an isolated container, and posts what it finds. When one account reaches its limit, it moves to the next. It is a different project from Alibaba’s Open Code Review.',
    ranHere: 'Nothing. It needs Docker or Podman and an AI plan, and our test account can use none of them.',
    lookElsewhere: 'You need an open source licence, or a model on your own machine. It supports neither.',
    runsOn: { text: 'Your machine, in Docker or Podman', href: 'https://github.com/BridgLabs/opencodereview#requirements' },
    model: { text: 'Claude, ChatGPT, OpenCode or Cursor plan', href: 'https://github.com/BridgLabs/opencodereview#requirements' },
    newPush: { text: 'Yes, the new changes', href: 'https://github.com/BridgLabs/opencodereview#features' },
    price: { text: 'Free under 100 people and US$1M revenue. The code is public, but the licence is not open source', href: 'https://github.com/BridgLabs/opencodereview#license-and-attribution' },
  },
  {
    id: 'alibaba',
    name: 'Open Code Review, by Alibaba',
    href: 'https://github.com/alibaba/open-code-review',
    bestFor: 'You like your coding agent, but it skips files in big changes.',
    about: 'A command line tool with fixed steps around the AI. Plain code picks the files and the rules, and the AI works through that list. It can call a model itself, or hand the list to the agent you already use.',
    ranHere: 'We installed version 1.15.1. Without any key, `ocr delegate preview` listed the changed file and `ocr delegate rule` printed the rules for it. `ocr review` stopped and asked for a model.',
    lookElsewhere: 'You want something that watches GitHub for you with no setup. For that you add its workflow and an API key.',
    runsOn: { text: 'Your machine or your CI', href: 'https://github.com/alibaba/open-code-review#how-to-use' },
    model: { text: 'API key, or the agent you have', href: 'https://github.com/alibaba/open-code-review#2-choose-a-review-mode' },
    newPush: { text: 'Yes, with its GitHub workflow', href: 'https://github.com/alibaba/open-code-review/blob/main/pages/src/content/docs/en/integrations/ci.md' },
    price: { text: 'Apache 2.0', href: 'https://github.com/alibaba/open-code-review/blob/main/LICENSE' },
  },
  {
    id: 'pr-agent',
    name: 'PR-Agent',
    href: 'https://github.com/The-PR-Agent/pr-agent',
    bestFor: 'Your code is on GitLab, Bitbucket, Azure DevOps or Gitea, and you have an API key.',
    about: 'One of the first open source reviewers. Qodo started it, and the community runs it now. It works as a GitHub Action, a command, a Docker image or a webhook, and it can use a local model through Ollama.',
    ranHere: 'We installed version 0.51.0 and gave it a plain diff file. It read the file, then stopped, because it had no API key. Its `doctor` command named the missing key.',
    lookElsewhere: 'You want to use a Claude or ChatGPT plan. We found neither in its docs.',
    runsOn: { text: 'Your CI, your machine or your server', href: 'https://github.com/The-PR-Agent/pr-agent#getting-started' },
    model: { text: 'API key, a Copilot or OpenCode Go plan, or a local model', href: 'https://docs.pr-agent.ai/usage-guide/changing_a_model/' },
    newPush: { text: 'If you turn it on', href: 'https://docs.pr-agent.ai/installation/github/' },
    price: { text: 'MIT', href: 'https://github.com/The-PR-Agent/pr-agent/blob/main/LICENSE' },
  },
  {
    id: 'pulldemon',
    name: 'Pulldemon, which is ours',
    href: 'https://github.com/harlan-zw/pulld',
    bestFor: 'You want a small MIT tool that uses your Claude or ChatGPT plan on your own machine, and you do not mind an early one.',
    about: '`npx pulldemon review` starts the Claude Code that you installed, on your own Claude plan. It works on Linux, in WSL2 and on a Mac. In WSL2 and on a Mac, we have tested it with a made-up login only, not with a real person’s. On Linux, `--driver codex` uses Codex and your ChatGPT plan instead. It posts nothing unless you ask. It is early, and the tools above are further along.',
    ranHere: 'We ran version 0.29.0 with `npx pulldemon review` in the same small repo. Without a login or a model it stopped, said how to set up each one, and sent no code.',
    lookElsewhere: 'You want to use your plan on changes that other people wrote. Pulldemon uses a Claude or ChatGPT login for your own changes only. It also needs your computer to be on.',
    runsOn: { text: 'Your machine', href: 'https://github.com/harlan-zw/pulld/blob/main/docs/where-your-code-goes.md' },
    model: { text: 'Your Claude or ChatGPT login, an API key or a local model', href: 'https://github.com/harlan-zw/pulld/blob/main/COMPLIANCE.md' },
    newPush: { text: 'After a longer GitHub setup, with an API key or a local model', href: 'https://github.com/harlan-zw/pulld/blob/main/docs/guides/connect-github.md' },
    price: { text: 'MIT. Free on every repo. A one-time US$49 key removes our name', href: 'https://pulld.dev/#license' },
  },
]
