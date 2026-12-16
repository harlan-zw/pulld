export const reviewCommand = 'npx pulldemon review'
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
    command: 'npx pulldemon init --mode review-only\nnpx pulldemon service install',
    detail: 'For a fresh profile, add your provider variables to ~/.config/pulld/daemon.env before installing the service.',
  },
  {
    title: 'Preview the repository changes',
    command: 'npx pulldemon onboard owner/repo --review-only --dir . --dry-run',
    detail: 'Sign in to the GitHub CLI. From your checkout, replace owner/repo with a public repository you own personally.',
  },
]
