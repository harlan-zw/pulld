import { connect } from 'node:net'
import { setTimeout as wait } from 'node:timers/promises'

const CONNECT_TIMEOUT_MS = 5_000
const PROXY_PORTS: Record<string, number> = { 'http:': 80, 'https:': 443, 'socks5:': 1080, 'socks5h:': 1080 }

/** The first address that Codex needs: OpenAI, or the proxy that the person set up. Undefined when we cannot tell. */
function firstAddress(env: Readonly<Record<string, string | undefined>>): { host: string, port: number } | undefined {
  const read = (name: string): string => (env[name] ?? env[name.toLowerCase()] ?? '').trim()
  const goesDirect = read('NO_PROXY').split(',').some(entry => ['*', 'chatgpt.com', '.chatgpt.com'].includes(entry.trim()))
  const proxy = goesDirect ? '' : read('HTTPS_PROXY') || read('ALL_PROXY')
  if (!proxy)
    return { host: 'chatgpt.com', port: 443 }
  const url = URL.parse(proxy.includes('://') ? proxy : `http://${proxy}`)
  const port = url ? Number(url.port) || PROXY_PORTS[url.protocol] : undefined
  return url && port ? { host: url.hostname.replace(/^\[|\]$/g, ''), port } : undefined
}

function canConnect(address: { host: string, port: number }, signal: AbortSignal): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ ...address, timeout: CONNECT_TIMEOUT_MS, signal })
    const end = (connected: boolean) => (): void => {
      socket.destroy()
      done(connected)
    }
    socket.once('connect', end(true)).once('error', end(false)).once('timeout', end(false))
  })
}

/**
 * True when no connection opens during all of this time. It sends nothing. Codex itself says nothing about a missing
 * network for a minute, and it tries for five. A computer that just woke up needs some seconds, so ask more than once.
 */
export async function isOffline(env: Readonly<Record<string, string | undefined>>, patienceMs: number, signal: AbortSignal): Promise<boolean> {
  const address = firstAddress(env)
  if (!address)
    return false
  const end = Date.now() + patienceMs
  while (!signal.aborted && !await canConnect(address, signal)) {
    if (Date.now() >= end)
      return !signal.aborted
    // The caller stops this wait when Codex answers or ends.
    await wait(Math.min(2_000, patienceMs / 4), undefined, { signal }).catch(() => {})
  }
  return false
}
