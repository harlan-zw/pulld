/** A small diff that changes one line in each file. */
export function diffOf(...paths: string[]): string {
  return paths.map(path => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`).join('')
}

/** Answers GitHub's diff request for a comparison, and nothing else. */
export function diffResponse(url: string, init: RequestInit | undefined, ...paths: string[]): Response | undefined {
  return url.includes('/compare/') && new Headers(init?.headers).get('accept')?.includes('diff')
    ? new Response(diffOf(...paths))
    : undefined
}
