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
    about: 'Anthropic’s own workflow. Type `/install-github-app` in Claude Code, and it writes the file for you. For many small teams this is all you need, and you can stop reading here.',
    ranHere: 'Nothing. It needs a Claude login. We read its docs, its source and its review instructions.',
    lookElsewhere: 'You want a check after every push. The ready-made review stops once Claude has commented, so you have to write a prompt of your own.',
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
    about: 'A GitHub App with a web console. The work runs in your GitHub Actions, on Claude Code, Codex or OpenCode. After a push it reads only the new changes. It can also fix failed checks and merge conflicts.',
    ranHere: 'We installed version 0.1.196 and read its commands. We stopped there, because setup needs a GitHub App and an account.',
    lookElsewhere: 'You do not want to sign in to a console, or give another GitHub App access to your code.',
    runsOn: { text: 'Your GitHub Actions, set up from their console', href: 'https://pullfrog.com/docs/getting-started' },
    model: { text: 'Claude, ChatGPT, Grok and other plans, or an API key', href: 'https://github.com/pullfrog/pullfrog#runs-on-the-subscription-you-already-pay-for' },
    newPush: { text: 'Yes, the new changes', href: 'https://pullfrog.com/docs/pr-reviews' },
    price: { text: 'MIT. Free for personal accounts and open source. US$30 a month for an organization’s private repos', href: 'https://github.com/pullfrog/pullfrog#pricing' },
  },
  {
    id: 'roborev',
    name: 'roborev',
    href: 'https://github.com/kenn-io/roborev',
    bestFor: 'You want problems found on each commit, before there is a pull request.',
    about: 'A small program on your machine. It reviews every commit in the background with the coding agent you already have, and shows the result in your terminal or browser. It can also watch GitHub and comment on pull requests.',
    ranHere: 'We installed version 0.79.0 and ran `roborev init` in a small repo. The next commit started it. With no agent installed, it said so and did not block the commit. With its built-in test agent, the review went through from start to end.',
    lookElsewhere: 'You only care about pull requests. Its main job is commits.',
    runsOn: { text: 'Your machine', href: 'https://github.com/kenn-io/roborev#what-you-can-do' },
    model: { text: 'The agent you have, such as Claude Code or Codex', href: 'https://github.com/kenn-io/roborev#what-you-can-do' },
    newPush: { text: 'Yes, every commit', href: 'https://roborev.io/docs/integrations/github.md' },
    price: { text: 'MIT', href: 'https://github.com/kenn-io/roborev/blob/main/LICENSE' },
  },
  {
    id: 'opencodereview',
    name: 'OpenCodeReview, by BridgLabs',
    href: 'https://github.com/BridgLabs/opencodereview',
    bestFor: 'You want pull request reviews from your own machine, on an AI plan you already have.',
    about: 'A web app that you run with Docker. It watches the repos you pick, reviews each pull request in a closed container, and posts what it finds. When one account reaches its limit, it moves to the next. It is a different project from Alibaba’s Open Code Review.',
    ranHere: 'Nothing. It needs Docker, which our test machine does not allow, and an AI plan.',
    lookElsewhere: 'You need an open source licence, or a model on your own machine. It supports neither.',
    runsOn: { text: 'Your machine, in Docker', href: 'https://github.com/BridgLabs/opencodereview#requirements' },
    model: { text: 'Claude, ChatGPT, OpenCode or Cursor plan', href: 'https://github.com/BridgLabs/opencodereview#requirements' },
    newPush: { text: 'Yes, the new changes', href: 'https://github.com/BridgLabs/opencodereview#features' },
    price: { text: 'Free under 100 people and US$1M revenue. The code is public, but the licence is not open source', href: 'https://github.com/BridgLabs/opencodereview#license-and-attribution' },
  },
  {
    id: 'alibaba',
    name: 'Open Code Review, by Alibaba',
    href: 'https://github.com/alibaba/open-code-review',
    bestFor: 'You like your coding agent, but it skips files in big changes.',
    about: 'A command line tool with fixed steps around the AI. Plain code picks the files and the rules, so the model cannot skip one. It can call a model itself, or hand the list to the agent you already use.',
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
    lookElsewhere: 'You want to use a Claude or ChatGPT plan. Its docs describe API keys and local models only.',
    runsOn: { text: 'Your CI, your machine or your server', href: 'https://github.com/The-PR-Agent/pr-agent#getting-started' },
    model: { text: 'API key or a local model', href: 'https://docs.pr-agent.ai/usage-guide/changing_a_model/' },
    newPush: { text: 'If you turn it on', href: 'https://docs.pr-agent.ai/installation/github/' },
    price: { text: 'MIT', href: 'https://github.com/The-PR-Agent/pr-agent/blob/main/LICENSE' },
  },
  {
    id: 'pulldemon',
    name: 'Pulldemon, which is ours',
    href: 'https://github.com/harlan-zw/pulld',
    bestFor: 'You want a small MIT tool with a local model, and you do not mind an early one.',
    about: 'It reviews a change in your terminal and posts nothing unless you ask. The model works in a sandbox on a copy of your files. It is early, and the tools above are further along.',
    ranHere: 'We ran version 0.27.1 the same way. Without a model it stopped, and said which ones it accepts.',
    lookElsewhere: 'You want to use a Claude or ChatGPT login, or reviews while your computer is off. Version 0.27.1 does neither.',
    runsOn: { text: 'Your machine', href: 'https://pulld.dev/docs/where-your-code-goes/' },
    model: { text: 'A local model or an API key', href: 'https://pulld.dev/docs/first-review/' },
    newPush: { text: 'Yes, after a longer GitHub setup', href: 'https://github.com/harlan-zw/pulld/blob/main/docs/guides/connect-github.md' },
    price: { text: 'MIT. Free on every repo', href: 'https://github.com/harlan-zw/pulld/blob/main/LICENSE.md' },
  },
]
