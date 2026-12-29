const CREDENTIAL_FILE_EXTENSIONS = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.kdbx',
  '.ovpn',
])

const CREDENTIAL_EXACT_NAMES = new Set([
  '.env',
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.git-credentials',
  '.htpasswd',
  '.pgpass',
  '.credentials.json',
  'credentials.json',
  'service-account.json',
  'serviceaccount.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
  'daemon.env',
  'watch.env',
])

const CREDENTIAL_DIR_SEGMENTS = new Set([
  '.ssh',
  '.gnupg',
  '.aws',
])

const PRIVATE_SSH_KEY_PREFIXES = ['id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa'] as const

/** Returns true when a repo-relative path points to an environment, private key, or credential file. */
export function isSensitiveCredentialPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '').replace(/\/+$/, '')
  if (!normalized)
    return false
  const segments = normalized.split('/').map(s => s.toLowerCase())
  for (const segment of segments) {
    if (CREDENTIAL_DIR_SEGMENTS.has(segment))
      return true
  }
  const lowerName = segments.at(-1) ?? ''
  if (CREDENTIAL_EXACT_NAMES.has(lowerName) || lowerName.startsWith('.env.'))
    return true
  if (lowerName === 'auth.json' && (segments.includes('.codex') || segments.includes('opencode')))
    return true
  for (const prefix of PRIVATE_SSH_KEY_PREFIXES) {
    if ((lowerName === prefix || lowerName.startsWith(`${prefix}.`)) && !lowerName.endsWith('.pub'))
      return true
  }
  const dotIdx = lowerName.lastIndexOf('.')
  if (dotIdx > 0 && CREDENTIAL_FILE_EXTENSIONS.has(lowerName.slice(dotIdx)))
    return true
  return false
}
