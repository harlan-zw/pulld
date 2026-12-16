import type { Result, TaskFailure } from './types.ts'
import { Buffer } from 'node:buffer'
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'
import { err, isPlainObject, ok } from './types.ts'

export const PULLD_LICENSE_PREFIX = 'pulld_lic_v1'
export const MAX_CUSTOM_FOOTER_CHARS = 240

/**
 * Default Ed25519 SPKI public key used for offline verification of `pulld_lic_v1` tokens.
 * Override with `PULLD_LICENSE_PUBLIC_KEY` in tests or private deployments.
 */
export const DEFAULT_PULLD_LICENSE_PUBLIC_KEY_PEM = [
  '-----BEGIN PUBLIC KEY-----',
  'MCowBQYDK2VwAyEAbIukDzqvhdA7y+fX5WjA2jdton1HS00ntBPZycdLQbM=',
  '-----END PUBLIC KEY-----',
].join('\n')

export type PulldLicenseTier = 'pro' | 'team'

export interface ReviewBrand {
  name: string
  logoUrl: string
  url: string
}

export interface ReviewBranding {
  hideBranding?: boolean
  customFooter?: string
  reviewBrand?: ReviewBrand
}

export interface PulldLicensePayload extends ReviewBranding {
  tier: PulldLicenseTier
  sub: string
  /** Optional Unix epoch expiration timestamp in seconds. */
  exp?: number
  hideBranding: true
}

export type PulldLicenseErrorReason
  = | 'missing'
    | 'malformed'
    | 'invalid_payload'
    | 'invalid_signature'
    | 'expired'
    | 'invalid_public_key'

export interface PulldLicenseFailure {
  _tag: 'InvalidLicense'
  reason: PulldLicenseErrorReason
  message: string
}

export type PulldLicenseVerification = Result<PulldLicensePayload, PulldLicenseFailure>

export interface ResolvedPulldLicense {
  valid: boolean
  payload?: PulldLicensePayload
  reason?: PulldLicenseErrorReason
  source?: 'env' | 'repo' | 'profile'
}

/** Keep the license subject and expiry out of review output. */
export function reviewBranding(license: ResolvedPulldLicense): ReviewBranding {
  if (!license.valid || !license.payload)
    return {}
  const { customFooter, reviewBrand } = license.payload
  return {
    hideBranding: true,
    ...(customFooter ? { customFooter } : {}),
    ...(reviewBrand ? { reviewBrand } : {}),
  }
}

function isBrandUrl(value: unknown): boolean {
  if (typeof value !== 'string' || value.length > 400 || !value.startsWith('https://') || /[\p{C}\s"<>\\]/u.test(value))
    return false
  try {
    const url = new URL(value)
    return !url.username && !url.password
  }
  catch {
    return false
  }
}

export function isReviewBrand(value: unknown): value is ReviewBrand {
  return isPlainObject(value)
    && typeof value.name === 'string'
    && /^[\p{L}\p{N}][\p{L}\p{N}\p{M} .&'’+-]{0,59}$/u.test(value.name)
    && isBrandUrl(value.url)
    && isBrandUrl(value.logoUrl)
}

export interface PulldLicenseKeyPair {
  publicKeyPem: string
  privateKeyPem: string
}

const VALID_LICENSE_TIERS = new Set<PulldLicenseTier>(['pro', 'team'])
const BASE64URL_SEGMENT = /^[\w-]+$/

function licenseErr(reason: PulldLicenseErrorReason, message: string): PulldLicenseVerification {
  return err({ _tag: 'InvalidLicense', reason, message })
}

function normalizePem(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.includes('\\n') && !trimmed.includes('\n'))
    return trimmed.replaceAll('\\n', '\n')
  return trimmed
}

function encodeBase64Url(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input
  return buf.toString('base64url')
}

function decodeBase64Url(segment: string): Buffer | null {
  if (segment.length === 0 || !BASE64URL_SEGMENT.test(segment))
    return null
  try {
    return Buffer.from(segment, 'base64url')
  }
  catch {
    return null
  }
}

function parseLicensePayloadObject(raw: unknown): Result<PulldLicensePayload, PulldLicenseFailure> {
  if (!isPlainObject(raw))
    return licenseErr('invalid_payload', 'License payload must be a JSON object.')

  const tier = raw.tier
  if (typeof tier !== 'string' || !VALID_LICENSE_TIERS.has(tier as PulldLicenseTier))
    return licenseErr('invalid_payload', 'License payload tier must be "pro" or "team".')

  const sub = raw.sub
  // eslint-disable-next-line no-control-regex
  if (typeof sub !== 'string' || sub.trim().length === 0 || sub.length > 256 || /[\u0000-\u001F\u007F]/.test(sub))
    return licenseErr('invalid_payload', 'License payload sub must be a non-empty string.')

  if (raw.hideBranding !== true)
    return licenseErr('invalid_payload', 'License payload hideBranding must be true.')

  let exp: number | undefined
  if (raw.exp !== undefined) {
    if (typeof raw.exp !== 'number' || !Number.isSafeInteger(raw.exp) || raw.exp <= 0)
      return licenseErr('invalid_payload', 'License payload exp must be a positive Unix epoch integer.')
    exp = raw.exp
  }

  let customFooter: string | undefined
  if (raw.customFooter !== undefined) {
    if (
      typeof raw.customFooter !== 'string'
      || raw.customFooter.trim().length === 0
      || raw.customFooter.length > MAX_CUSTOM_FOOTER_CHARS
      // eslint-disable-next-line no-control-regex
      || /[\u0000-\u001F\u007F]/.test(raw.customFooter)
    ) {
      return licenseErr('invalid_payload', `License payload customFooter must be a single-line string up to ${MAX_CUSTOM_FOOTER_CHARS} characters.`)
    }
    customFooter = raw.customFooter.trim()
  }

  let reviewBrand: ReviewBrand | undefined
  if (raw.reviewBrand !== undefined) {
    if (customFooter)
      return licenseErr('invalid_payload', 'Use either reviewBrand or customFooter in your license.')
    if (!isReviewBrand(raw.reviewBrand))
      return licenseErr('invalid_payload', 'Set a plain name, an HTTPS logoUrl and an HTTPS url for reviewBrand.')
    const { name, logoUrl, url } = raw.reviewBrand
    reviewBrand = { name, logoUrl, url }
  }

  return ok({
    tier: tier as PulldLicenseTier,
    sub: sub.trim(),
    ...(exp !== undefined ? { exp } : {}),
    hideBranding: true,
    ...(customFooter !== undefined ? { customFooter } : {}),
    ...(reviewBrand ? { reviewBrand } : {}),
  })
}

/** Generates a fresh Ed25519 key pair in PEM format for issuing or testing Pulld licenses. */
export function generatePulldLicenseKeyPair(): PulldLicenseKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  return {
    publicKeyPem: publicKey,
    privateKeyPem: privateKey,
  }
}

/** Signs a validated Pulld license payload into an offline-verifiable `pulld_lic_v1.<payload>.<sig>` token. */
export function signPulldLicense(
  payload: PulldLicensePayload,
  privateKeyPem: string,
): Result<string, TaskFailure> {
  const validated = parseLicensePayloadObject(payload)
  if (validated._tag === 'Err')
    return err({ _tag: 'Configuration', message: validated.error.message })

  let privateKey: ReturnType<typeof createPrivateKey>
  try {
    privateKey = createPrivateKey(normalizePem(privateKeyPem))
  }
  catch {
    return err({ _tag: 'Configuration', message: 'Invalid Ed25519 private key PEM.' })
  }
  if (privateKey.asymmetricKeyType !== 'ed25519')
    return err({ _tag: 'Configuration', message: 'License signing key must be an Ed25519 private key.' })

  const encodedPayload = encodeBase64Url(JSON.stringify(validated.value))
  const signingInput = `${PULLD_LICENSE_PREFIX}.${encodedPayload}`
  const signature = sign(null, Buffer.from(signingInput, 'utf8'), privateKey)
  return ok(`${signingInput}.${encodeBase64Url(signature)}`)
}

/**
 * Verifies a `pulld_lic_v1.<base64url-payload>.<base64url-sig>` token completely offline using Ed25519.
 * Never performs network requests.
 */
export function verifyPulldLicense(
  token: string | undefined,
  publicKeyPem: string = DEFAULT_PULLD_LICENSE_PUBLIC_KEY_PEM,
  nowSec: number = Math.floor(Date.now() / 1000),
): PulldLicenseVerification {
  const trimmed = token?.trim() ?? ''
  if (trimmed.length === 0)
    return licenseErr('missing', 'License token is empty.')

  const parts = trimmed.split('.')
  if (parts.length !== 3 || parts[0] !== PULLD_LICENSE_PREFIX)
    return licenseErr('malformed', `License token must use format "${PULLD_LICENSE_PREFIX}.<payload>.<sig>".`)

  const [, encodedPayload, encodedSignature] = parts as [string, string, string]
  const payloadBytes = decodeBase64Url(encodedPayload)
  const signatureBytes = decodeBase64Url(encodedSignature)
  if (!payloadBytes || !signatureBytes || signatureBytes.length !== 64)
    return licenseErr('malformed', 'License token contains invalid base64url segments.')

  let publicKey: ReturnType<typeof createPublicKey>
  try {
    publicKey = createPublicKey(normalizePem(publicKeyPem))
  }
  catch {
    return licenseErr('invalid_public_key', 'Configured license public key PEM is invalid.')
  }
  if (publicKey.asymmetricKeyType !== 'ed25519')
    return licenseErr('invalid_public_key', 'Configured license public key must be Ed25519.')

  const signingInput = Buffer.from(`${PULLD_LICENSE_PREFIX}.${encodedPayload}`, 'utf8')
  let signatureValid = false
  try {
    signatureValid = verify(null, signingInput, publicKey, signatureBytes)
  }
  catch {
    signatureValid = false
  }
  if (!signatureValid)
    return licenseErr('invalid_signature', 'License signature verification failed.')

  let rawJson: unknown
  try {
    rawJson = JSON.parse(payloadBytes.toString('utf8'))
  }
  catch {
    return licenseErr('invalid_payload', 'License payload is not valid JSON.')
  }

  const parsedPayload = parseLicensePayloadObject(rawJson)
  if (parsedPayload._tag === 'Err')
    return parsedPayload

  if (parsedPayload.value.exp !== undefined && nowSec >= parsedPayload.value.exp)
    return licenseErr('expired', 'License token has expired.')

  return ok(parsedPayload.value)
}

/**
 * Resolves the highest-precedence offline license key from environment, repository config, or daemon profile.
 * Precedence: `PULLD_LICENSE_KEY` env var > `.pulld.yaml` `licenseKey` > `profile.yaml` `licenseKey`.
 */
export function resolvePulldLicense(sources: {
  envKey?: string
  repoConfigKey?: string
  profileKey?: string
  publicKeyPem?: string
  envPublicKeyPem?: string
  nowSec?: number
}): ResolvedPulldLicense {
  const effectivePublicKey = sources.publicKeyPem?.trim()
    || sources.envPublicKeyPem?.trim()
    || DEFAULT_PULLD_LICENSE_PUBLIC_KEY_PEM
  const candidates: Array<{ source: 'env' | 'repo' | 'profile', raw: string | undefined }> = [
    { source: 'env', raw: sources.envKey },
    { source: 'repo', raw: sources.repoConfigKey },
    { source: 'profile', raw: sources.profileKey },
  ]

  let firstFailureReason: PulldLicenseErrorReason | undefined
  for (const candidate of candidates) {
    const trimmed = candidate.raw?.trim()
    if (!trimmed)
      continue
    const verified = verifyPulldLicense(trimmed, effectivePublicKey, sources.nowSec)
    if (verified._tag === 'Ok') {
      return {
        valid: true,
        payload: verified.value,
        source: candidate.source,
      }
    }
    firstFailureReason ??= verified.error.reason
  }

  return {
    valid: false,
    ...(firstFailureReason ? { reason: firstFailureReason } : {}),
  }
}

export function licenseWarning(license: ResolvedPulldLicense): string | undefined {
  if (license.reason)
    return `Pulldemon could not verify the license key (${license.reason}). Using the default review footer.`
}
