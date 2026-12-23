/** Replaces every word a person can see. The hidden lines and the action markers stay. */
export function rewordVisibleText(body: string): string {
  const lines = body.split('\n')
  const start = lines.findIndex(line => !line.startsWith('<!-- pulld:'))
  return [
    ...lines.slice(0, start),
    'Something else entirely.',
    ...[...body.matchAll(/<!-- pulld:action:[^>]+ -->/g)].map(([marker]) => `- [ ] Other ${marker}`),
  ].join('\n')
}
