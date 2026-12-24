export const reviewCommand = 'npx pulldemon review'
/** Ollama's own address. The person replaces the model name. */
export const localModelCommands = [
  'export PULLD_HTTP_BASE_URL=http://127.0.0.1:11434',
  'export PULLD_HTTP_MODEL=qwen2.5-coder:32b',
  reviewCommand,
].join('\n')
export const pullRequestCommand = 'npx pulldemon review --pr 123'
export const pluginCommand = 'claude plugin marketplace add harlan-zw/pulld && claude plugin install pulldemon@pulldemon'
export const leftCommand = '/pulldemon:left 123'
export const doctorCommand = 'npx pulldemon doctor'
export const uiCommand = 'npx pulldemon ui'
export const selfHostCommand = 'npx pulldemon relay deploy --dir ./relay --owners <github-login>'

export const automaticReviewSteps = [
  {
    title: 'Sign in to the public relay',
    command: 'npx pulldemon login',
    detail: 'Authorize this computer with GitHub. Pulldemon saves your snapshot key pair locally.',
  },
  {
    title: 'Start the review service',
    command: 'npm install --global pulldemon\npulldemon init --mode review-only\npulldemon service install',
    detail: 'Install Pulldemon first, so that the service has a fixed copy. For a fresh profile, add your provider variables to ~/.config/pulld/daemon.env before installing the service. On Ubuntu 24.04 and 26.04, the last command says Installed, but the service stays down for now. Use the example unit in docs/guides/sandbox.md there.',
  },
  {
    title: 'Preview the repository changes',
    command: 'npx pulldemon onboard owner/repo --review-only --dir . --dry-run',
    detail: 'Sign in to the GitHub CLI. From your checkout, replace owner/repo with a public repository you own personally.',
  },
]

export const skillCommand = 'npx skills add harlan-zw/pulld --skill pulld-review'
export const skillPrompt = 'Use pulld-review on my uncommitted edits with my configured provider. If setup is missing, preview the diff here.'
