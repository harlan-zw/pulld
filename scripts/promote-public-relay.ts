import { isDeepStrictEqual } from 'node:util'

interface Binding {
  type: string
  name: string
}

interface Version {
  id: string
  number: number
  resources: {
    bindings: Binding[]
    script: { etag: string }
    script_runtime: object
  }
}

interface Deployment {
  versions: { version_id: string, percentage: number }[]
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

function checkResources(base: Version['resources'], next: Version['resources']) {
  const etag = base.script.etag
  if (typeof etag !== 'string' || !etag.trim() || next.script.etag !== etag)
    throw new Error('The staged version must have the same Worker code as the active version.')
  const ordinary = (bindings: Binding[]) => bindings.filter(b => b.type !== 'secret_text').sort((a, b) => a.name.localeCompare(b.name))
  if (!base.script_runtime || !isDeepStrictEqual(base.script_runtime, next.script_runtime)
    || !isDeepStrictEqual(ordinary(base.bindings), ordinary(next.bindings))) {
    throw new Error('The staged version changed the runtime or a non-secret binding.')
  }
  const secrets = new Set(next.bindings.filter(b => b.type === 'secret_text').map(b => b.name))
  if (!secrets.size || base.bindings.some(b => b.type === 'secret_text' && !secrets.has(b.name)))
    throw new Error('Secret promotion cannot remove existing secrets.')
}

export async function promotePublicRelay(env: NodeJS.ProcessEnv, request: typeof fetch) {
  const { PUBLIC_BASE_VERSION: base, PUBLIC_SECRET_VERSION: staged, CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = env
  if (env.GITHUB_REF !== 'refs/heads/main' || env.GITHUB_EVENT_NAME !== 'workflow_dispatch')
    throw new Error('Only a manual dispatch on main can promote public relay secrets.')
  if (!base || !staged || !uuid.test(base) || !uuid.test(staged) || base === staged)
    throw new Error('Provide distinct UUIDs for the active and staged public relay versions.')
  if (!account || !/^[a-f0-9]{32}$/i.test(account) || !token)
    throw new Error('Missing Cloudflare account or token.')

  // Only the production workflow can change traffic. Do not retry a write with an unknown outcome.
  async function api<T>(path: string, body?: object): Promise<T> {
    const url = `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/pulld-public-relay/${path}`
    const response = await request(url, {
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
    })
    // JSON parse errors can include private response text.
    const data = response.ok && await response.json().catch(() => null) as { success: boolean, result: T } | null
    if (!data || data.success !== true || !data.result)
      throw new Error('Cloudflare request failed. Check the active deployment before retrying.')
    return data.result
  }

  async function checkTraffic(expected: string) {
    const { deployments } = await api<{ deployments: Deployment[] }>('deployments')
    const traffic = deployments[0]?.versions
    if (traffic?.length !== 1 || traffic[0]?.version_id !== expected || traffic[0].percentage !== 100)
      throw new Error('The expected public relay version must serve all traffic. Check the active deployment.')
  }

  // Wrangler applies secret updates to the latest upload, even when another version serves traffic.
  const [previous, next] = await Promise.all([api<Version>(`versions/${base}`), api<Version>(`versions/${staged}`)])
  if (previous.id !== base || next.id !== staged || !Number.isInteger(previous.number) || next.number !== previous.number + 1)
    throw new Error('Stage secrets directly on the active public relay version.')
  checkResources(previous.resources, next.resources)
  const { items } = await api<{ items: { id: string }[] }>('versions')
  if (items[0]?.id !== staged)
    throw new Error('The staged version must be the latest upload.')
  await checkTraffic(base)
  await api('deployments', { strategy: 'percentage', versions: [{ version_id: staged, percentage: 100 }] })
  await checkTraffic(staged)
}

if (import.meta.main)
  await promotePublicRelay(process.env, fetch)
