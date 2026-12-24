export const repositoryUrl = 'https://github.com/harlan-zw/pulld'
export const discordUrl = 'https://discord.gg/275MBUBvgP'

interface SiteLink {
  label: string
  to: string
}

/** Reading order for `docs/*.md`. Each path is the file name. */
export const docLinks: SiteLink[] = [
  { label: 'First review', to: '/docs/first-review/' },
  { label: 'Review a pull request', to: '/docs/review-a-pull-request/' },
  { label: 'Claude Code plugin', to: '/docs/claude-code-plugin/' },
  { label: 'Limits and failures', to: '/docs/limits-and-failures/' },
  { label: 'Where your code goes', to: '/docs/where-your-code-goes/' },
  { label: 'Remove it completely', to: '/docs/remove/' },
]

export const headerLinks: SiteLink[] = [
  { label: 'Real reviews', to: '/#examples' },
  { label: 'Docs', to: '/docs/' },
  { label: 'Price', to: '/#license' },
]

export const footerLinks: SiteLink[] = [
  { label: 'Docs', to: '/docs/' },
  { label: 'Where your code goes', to: '/docs/where-your-code-goes/' },
  { label: 'Alternatives', to: '/compare/self-hosted-code-review/' },
  { label: 'Claude review guide', to: '/guides/claude-code-review-github-action/' },
  { label: 'Price', to: '/#license' },
  { label: 'Support', to: '/support/' },
  { label: 'Privacy', to: '/privacy/' },
  { label: 'Security', to: '/security/' },
  { label: '/raw', to: '/raw/' },
]
