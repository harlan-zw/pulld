import type { KeyObject } from 'node:crypto'
import type { Result, TaskFailure } from './types.ts'
import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto'
import { chmod, lstat, mkdir, open, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { err, isPlainObject, ok } from './types.ts'

export const E2EE_PUBLIC_KEY_PREFIX = 'pulld_pk_v1.'
export const E2EE_PRIVATE_KEY_PREFIX = 'pulld_sk_v1.'
export const E2EE_ENVELOPE_VERSION = 1 as const
export const E2EE_ENVELOPE_ALG = 'x25519-hkdf-sha256-aes256gcm' as const
export const SNAPSHOT_E2EE_MAGIC = 'PULLD_E2EE_V1\n'

const E2EE_HKDF_INFO_PREFIX = 'pulld-e2ee-v1:'
const MAX_AAD_BYTES = 1024
const RAW_X25519_KEY_BYTES = 32
const AES_GCM_IV_BYTES = 12
const AES_GCM_TAG_BYTES = 16
const AES_256_KEY_BYTES = 32
const BASE64URL_RE = /^[\w-]*$/

// ASN.1 DER prefixes for RFC 8410 X25519 keys (OID 1.3.101.110).
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')

const SNAPSHOT_E2EE_MAGIC_BYTES = Buffer.from(SNAPSHOT_E2EE_MAGIC, 'utf8')
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false })

export interface E2eeKeyPair {
  readonly publicKey: string
  readonly privateKey: string
}

export interface SealedEnvelope {
  readonly _tag: 'SealedEnvelope'
  readonly v: 1
  readonly alg: 'x25519-hkdf-sha256-aes256gcm'
  readonly epk: string
  readonly iv: string
  readonly tag: string
  readonly aad: string
  readonly ct: string
}

function encodeBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url')
}

function decodeBase64UrlStrict(segment: string): Uint8Array | null {
  if (!BASE64URL_RE.test(segment))
    return null
  const decoded = Buffer.from(segment, 'base64url')
  if (decoded.toString('base64url') !== segment)
    return null
  return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength)
}

function isAllZero(bytes: Uint8Array): boolean {
  let acc = 0
  for (let i = 0; i < bytes.length; i++)
    acc |= bytes[i] ?? 0
  return acc === 0
}

function constantTimeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.byteLength !== bufB.byteLength)
    return false
  return timingSafeEqual(bufA, bufB)
}

function validateAad(aad: string, label: string): Result<string, TaskFailure> {
  if (typeof aad !== 'string' || aad.length === 0)
    return err({ _tag: 'Configuration', message: `${label} must be a non-empty string.` })
  if (Buffer.byteLength(aad, 'utf8') > MAX_AAD_BYTES)
    return err({ _tag: 'Configuration', message: `${label} exceeds the ${MAX_AAD_BYTES}-byte limit.` })
  if (aad.includes('\0') || aad.includes('\r') || aad.includes('\n'))
    return err({ _tag: 'Configuration', message: `${label} must not contain control or newline characters.` })
  return ok(aad)
}

function importRawX25519PublicKey(raw: Uint8Array): Result<KeyObject, TaskFailure> {
  if (raw.byteLength !== RAW_X25519_KEY_BYTES || isAllZero(raw))
    return err({ _tag: 'Configuration', message: 'Invalid X25519 public key bytes.' })
  try {
    const der = Buffer.concat([X25519_SPKI_PREFIX, Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)])
    return ok(createPublicKey({ key: der, format: 'der', type: 'spki' }))
  }
  catch {
    return err({ _tag: 'Configuration', message: 'Failed to parse X25519 public key.' })
  }
}

function importRawX25519PrivateKey(raw: Uint8Array): Result<KeyObject, TaskFailure> {
  if (raw.byteLength !== RAW_X25519_KEY_BYTES || isAllZero(raw))
    return err({ _tag: 'Configuration', message: 'Invalid X25519 private key bytes.' })
  try {
    const der = Buffer.concat([X25519_PKCS8_PREFIX, Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)])
    return ok(createPrivateKey({ key: der, format: 'der', type: 'pkcs8' }))
  }
  catch {
    return err({ _tag: 'Configuration', message: 'Failed to parse X25519 private key.' })
  }
}

function exportRawX25519PublicKey(key: KeyObject): Uint8Array {
  const der = key.export({ format: 'der', type: 'spki' }) as Buffer
  return new Uint8Array(der.subarray(X25519_SPKI_PREFIX.byteLength))
}

function exportRawX25519PrivateKey(key: KeyObject): Uint8Array {
  const der = key.export({ format: 'der', type: 'pkcs8' }) as Buffer
  return new Uint8Array(der.subarray(X25519_PKCS8_PREFIX.byteLength))
}

function deriveAesKey(sharedSecret: Uint8Array, epkRaw: Uint8Array, recipientPublicRaw: Uint8Array, aad: string): Buffer {
  const salt = Buffer.concat([
    Buffer.from(epkRaw.buffer, epkRaw.byteOffset, epkRaw.byteLength),
    Buffer.from(recipientPublicRaw.buffer, recipientPublicRaw.byteOffset, recipientPublicRaw.byteLength),
  ])
  const info = Buffer.from(`${E2EE_HKDF_INFO_PREFIX}${aad}`, 'utf8')
  const derived = hkdfSync('sha256', sharedSecret, salt, info, AES_256_KEY_BYTES)
  return Buffer.from(derived)
}

/**
 * Generates a fresh X25519 key pair for zero-knowledge Pulld E2EE envelopes.
 */
export function generateE2eeKeyPair(): E2eeKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('x25519')
  const rawPub = exportRawX25519PublicKey(publicKey)
  const rawPriv = exportRawX25519PrivateKey(privateKey)
  return {
    publicKey: `${E2EE_PUBLIC_KEY_PREFIX}${encodeBase64Url(rawPub)}`,
    privateKey: `${E2EE_PRIVATE_KEY_PREFIX}${encodeBase64Url(rawPriv)}`,
  }
}

/**
 * Parses and validates a `pulld_pk_v1.<base64url>` X25519 public key into its 32 raw bytes.
 */
export function parseE2eePublicKey(raw: string): Result<Uint8Array, TaskFailure> {
  if (typeof raw !== 'string')
    return err({ _tag: 'Configuration', message: 'E2EE public key must be a string.' })
  const trimmed = raw.trim()
  if (!trimmed.startsWith(E2EE_PUBLIC_KEY_PREFIX))
    return err({ _tag: 'Configuration', message: `E2EE public key must start with "${E2EE_PUBLIC_KEY_PREFIX}".` })
  const body = trimmed.slice(E2EE_PUBLIC_KEY_PREFIX.length)
  if (!body)
    return err({ _tag: 'Configuration', message: 'E2EE public key is empty.' })
  const bytes = decodeBase64UrlStrict(body)
  if (!bytes || bytes.byteLength !== RAW_X25519_KEY_BYTES || isAllZero(bytes))
    return err({ _tag: 'Configuration', message: 'E2EE public key must encode a valid 32-byte X25519 public key.' })
  return ok(bytes)
}

/**
 * Parses and validates a `pulld_sk_v1.<base64url>` X25519 private key into its 32 raw bytes.
 */
export function parseE2eePrivateKey(raw: string): Result<Uint8Array, TaskFailure> {
  if (typeof raw !== 'string')
    return err({ _tag: 'Configuration', message: 'E2EE private key must be a string.' })
  const trimmed = raw.trim()
  if (!trimmed.startsWith(E2EE_PRIVATE_KEY_PREFIX))
    return err({ _tag: 'Configuration', message: `E2EE private key must start with "${E2EE_PRIVATE_KEY_PREFIX}".` })
  const body = trimmed.slice(E2EE_PRIVATE_KEY_PREFIX.length)
  if (!body)
    return err({ _tag: 'Configuration', message: 'E2EE private key is empty.' })
  const bytes = decodeBase64UrlStrict(body)
  if (!bytes || bytes.byteLength !== RAW_X25519_KEY_BYTES || isAllZero(bytes))
    return err({ _tag: 'Configuration', message: 'E2EE private key must encode a valid 32-byte X25519 private key.' })
  return ok(bytes)
}

/**
 * Derives the matching `pulld_pk_v1.<base64url>` public key from a private key string.
 */
export function derivePublicKeyFromPrivateKey(privateKey: string): Result<string, TaskFailure> {
  const privBytes = parseE2eePrivateKey(privateKey)
  if (privBytes._tag === 'Err')
    return privBytes
  const privKeyObj = importRawX25519PrivateKey(privBytes.value)
  if (privKeyObj._tag === 'Err')
    return privKeyObj
  try {
    const pubKeyObj = createPublicKey(privKeyObj.value)
    const pubRaw = exportRawX25519PublicKey(pubKeyObj)
    return ok(`${E2EE_PUBLIC_KEY_PREFIX}${encodeBase64Url(pubRaw)}`)
  }
  catch {
    return err({ _tag: 'Configuration', message: 'Failed to derive X25519 public key from private key.' })
  }
}

/**
 * Runtime type guard for a structurally valid `SealedEnvelope`.
 */
export function isSealedEnvelope(value: unknown): value is SealedEnvelope {
  if (!isPlainObject(value))
    return false
  if (value._tag !== 'SealedEnvelope' || value.v !== E2EE_ENVELOPE_VERSION || value.alg !== E2EE_ENVELOPE_ALG)
    return false
  if (
    typeof value.epk !== 'string'
    || typeof value.iv !== 'string'
    || typeof value.tag !== 'string'
    || typeof value.aad !== 'string'
    || typeof value.ct !== 'string'
  ) {
    return false
  }
  if (value.aad.length === 0 || Buffer.byteLength(value.aad, 'utf8') > MAX_AAD_BYTES)
    return false
  const epk = decodeBase64UrlStrict(value.epk)
  if (!epk || epk.byteLength !== RAW_X25519_KEY_BYTES || isAllZero(epk))
    return false
  const iv = decodeBase64UrlStrict(value.iv)
  if (!iv || iv.byteLength !== AES_GCM_IV_BYTES)
    return false
  const tag = decodeBase64UrlStrict(value.tag)
  if (!tag || tag.byteLength !== AES_GCM_TAG_BYTES)
    return false
  if (decodeBase64UrlStrict(value.ct) === null)
    return false
  return true
}

/**
 * Seals plaintext bytes into an X25519 + HKDF-SHA256 + AES-256-GCM envelope bound to `aad`.
 */
export function sealBytes(
  plaintext: Uint8Array,
  recipientPublicKey: string,
  aad: string,
): Result<SealedEnvelope, TaskFailure> {
  const validAad = validateAad(aad, 'AAD')
  if (validAad._tag === 'Err')
    return validAad
  const recipientPubRaw = parseE2eePublicKey(recipientPublicKey)
  if (recipientPubRaw._tag === 'Err')
    return recipientPubRaw
  const recipientPubObj = importRawX25519PublicKey(recipientPubRaw.value)
  if (recipientPubObj._tag === 'Err')
    return recipientPubObj

  const ephemeral = generateKeyPairSync('x25519')
  const epkRaw = exportRawX25519PublicKey(ephemeral.publicKey)

  let sharedSecret: Buffer
  try {
    sharedSecret = diffieHellman({
      privateKey: ephemeral.privateKey,
      publicKey: recipientPubObj.value,
    })
  }
  catch {
    return err({ _tag: 'Authorization', message: 'Failed to compute X25519 shared secret.' })
  }
  if (sharedSecret.byteLength !== RAW_X25519_KEY_BYTES || isAllZero(sharedSecret))
    return err({ _tag: 'Authorization', message: 'Rejected low-order X25519 recipient public key.' })

  const aesKey = deriveAesKey(sharedSecret, epkRaw, recipientPubRaw.value, validAad.value)
  const iv = randomBytes(AES_GCM_IV_BYTES)

  const cipher = createCipheriv('aes-256-gcm', aesKey, iv)
  cipher.setAAD(Buffer.from(validAad.value, 'utf8'))
  const ctBuf = Buffer.concat([
    cipher.update(Buffer.from(plaintext.buffer, plaintext.byteOffset, plaintext.byteLength)),
    cipher.final(),
  ])
  const tagBuf = cipher.getAuthTag()

  return ok({
    _tag: 'SealedEnvelope',
    v: E2EE_ENVELOPE_VERSION,
    alg: E2EE_ENVELOPE_ALG,
    epk: encodeBase64Url(epkRaw),
    iv: encodeBase64Url(iv),
    tag: encodeBase64Url(tagBuf),
    aad: validAad.value,
    ct: encodeBase64Url(ctBuf),
  })
}

/**
 * Verifies structure, algorithm, version, and exact AAD before decrypting a `SealedEnvelope`.
 */
export function openBytes(
  envelope: unknown,
  recipientPrivateKey: string,
  expectedAad: string,
): Result<Uint8Array, TaskFailure> {
  const validExpectedAad = validateAad(expectedAad, 'Expected AAD')
  if (validExpectedAad._tag === 'Err')
    return validExpectedAad

  if (!isSealedEnvelope(envelope))
    return err({ _tag: 'Authorization', message: 'Invalid or malformed E2EE sealed envelope.' })

  if (!constantTimeStringEqual(envelope.aad, validExpectedAad.value))
    return err({ _tag: 'Authorization', message: 'E2EE envelope context (AAD) mismatch.' })

  const privRaw = parseE2eePrivateKey(recipientPrivateKey)
  if (privRaw._tag === 'Err')
    return privRaw
  const privKeyObj = importRawX25519PrivateKey(privRaw.value)
  if (privKeyObj._tag === 'Err')
    return privKeyObj

  let recipientPubRaw: Uint8Array
  try {
    recipientPubRaw = exportRawX25519PublicKey(createPublicKey(privKeyObj.value))
  }
  catch {
    return err({ _tag: 'Configuration', message: 'Failed to derive recipient public key from private key.' })
  }

  const epkRaw = decodeBase64UrlStrict(envelope.epk)
  const ivRaw = decodeBase64UrlStrict(envelope.iv)
  const tagRaw = decodeBase64UrlStrict(envelope.tag)
  const ctRaw = decodeBase64UrlStrict(envelope.ct)
  if (!epkRaw || !ivRaw || !tagRaw || !ctRaw)
    return err({ _tag: 'Authorization', message: 'Invalid base64url encoding in E2EE sealed envelope.' })

  const epkObj = importRawX25519PublicKey(epkRaw)
  if (epkObj._tag === 'Err')
    return err({ _tag: 'Authorization', message: 'Invalid ephemeral X25519 public key in E2EE envelope.' })

  let sharedSecret: Buffer
  try {
    sharedSecret = diffieHellman({
      privateKey: privKeyObj.value,
      publicKey: epkObj.value,
    })
  }
  catch {
    return err({ _tag: 'Authorization', message: 'Failed to derive X25519 shared secret for E2EE envelope.' })
  }
  if (sharedSecret.byteLength !== RAW_X25519_KEY_BYTES || isAllZero(sharedSecret))
    return err({ _tag: 'Authorization', message: 'Rejected low-order ephemeral X25519 public key.' })

  const aesKey = deriveAesKey(sharedSecret, epkRaw, recipientPubRaw, validExpectedAad.value)
  try {
    const decipher = createDecipheriv('aes-256-gcm', aesKey, ivRaw)
    decipher.setAAD(Buffer.from(validExpectedAad.value, 'utf8'))
    decipher.setAuthTag(tagRaw)
    const plain = Buffer.concat([decipher.update(ctRaw), decipher.final()])
    return ok(new Uint8Array(plain.buffer, plain.byteOffset, plain.byteLength))
  }
  catch {
    return err({ _tag: 'Authorization', message: 'Failed to decrypt E2EE envelope: authentication tag or key mismatch.' })
  }
}

/**
 * Serializes a JSON-compatible value and seals it into an E2EE envelope bound to `aad`.
 */
export function sealJson(
  value: unknown,
  recipientPublicKey: string,
  aad: string,
): Result<SealedEnvelope, TaskFailure> {
  let encoded: string | undefined
  try {
    encoded = JSON.stringify(value)
  }
  catch {
    return err({ _tag: 'Configuration', message: 'Value cannot be serialized to JSON for E2EE sealing.' })
  }
  if (encoded === undefined)
    return err({ _tag: 'Configuration', message: 'Value cannot be serialized to JSON for E2EE sealing.' })
  return sealBytes(Buffer.from(encoded, 'utf8'), recipientPublicKey, aad)
}

/**
 * Decrypts a `SealedEnvelope` and parses its UTF-8 JSON payload.
 */
export function openJson(
  envelope: unknown,
  recipientPrivateKey: string,
  expectedAad: string,
): Result<unknown, TaskFailure> {
  const opened = openBytes(envelope, recipientPrivateKey, expectedAad)
  if (opened._tag === 'Err')
    return opened
  let text: string
  try {
    text = utf8Decoder.decode(opened.value)
  }
  catch {
    return err({ _tag: 'Permanent', message: 'Decrypted E2EE payload is not valid UTF-8.' })
  }
  try {
    return ok(JSON.parse(text) as unknown)
  }
  catch {
    return err({ _tag: 'Permanent', message: 'Decrypted E2EE payload is not valid JSON.' })
  }
}

/**
 * Formats the canonical AAD context string binding a snapshot ciphertext to one job and repository.
 */
export function formatSnapshotAad(jobId: string, repository: string): string {
  return `pulld:snapshot:v1:${jobId.trim()}:${repository.trim().toLowerCase()}`
}

/**
 * Encodes a sealed snapshot envelope with the `PULLD_E2EE_V1\n` magic header for opaque relay transport.
 */
export function encodeSealedSnapshot(envelope: SealedEnvelope): Buffer {
  return Buffer.concat([SNAPSHOT_E2EE_MAGIC_BYTES, Buffer.from(JSON.stringify(envelope), 'utf8')])
}

/**
 * Returns true when a downloaded snapshot buffer begins with the `PULLD_E2EE_V1\n` magic header.
 */
export function isSealedSnapshotBuffer(bytes: Uint8Array): boolean {
  if (bytes.byteLength < SNAPSHOT_E2EE_MAGIC_BYTES.byteLength)
    return false
  for (let i = 0; i < SNAPSHOT_E2EE_MAGIC_BYTES.byteLength; i++) {
    if (bytes[i] !== SNAPSHOT_E2EE_MAGIC_BYTES[i])
      return false
  }
  return true
}

/**
 * Decodes a `PULLD_E2EE_V1\n` snapshot payload into a validated `SealedEnvelope`.
 */
export function decodeSealedSnapshot(bytes: Uint8Array): Result<SealedEnvelope, TaskFailure> {
  if (!isSealedSnapshotBuffer(bytes))
    return err({ _tag: 'Configuration', message: 'Snapshot buffer does not carry the PULLD_E2EE_V1 header.' })
  const jsonSlice = bytes.subarray(SNAPSHOT_E2EE_MAGIC_BYTES.byteLength)
  let text: string
  try {
    text = utf8Decoder.decode(jsonSlice)
  }
  catch {
    return err({ _tag: 'Authorization', message: 'Encrypted snapshot envelope is not valid UTF-8.' })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  }
  catch {
    return err({ _tag: 'Authorization', message: 'Encrypted snapshot envelope contains invalid JSON.' })
  }
  if (!isSealedEnvelope(parsed))
    return err({ _tag: 'Authorization', message: 'Encrypted snapshot envelope failed schema validation.' })
  return ok(parsed)
}

/**
 * Resolves the default `~/.config/pulld/e2ee.key` path respecting `XDG_CONFIG_HOME` and `HOME`.
 */
export function resolveDefaultE2eeKeyPath(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_CONFIG_HOME?.trim()
  if (xdg)
    return join(xdg, 'pulld', 'e2ee.key')
  const home = env.HOME?.trim() || homedir()
  return join(home, '.config', 'pulld', 'e2ee.key')
}

function parseStoredKeyFileContent(raw: string): Result<E2eeKeyPair, TaskFailure> {
  const trimmed = raw.trim()
  if (!trimmed)
    return err({ _tag: 'Configuration', message: 'E2EE key file is empty.' })

  if (trimmed.startsWith('{')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed) as unknown
    }
    catch {
      return err({ _tag: 'Configuration', message: 'E2EE key file contains invalid JSON.' })
    }
    if (!isPlainObject(parsed) || typeof parsed.privateKey !== 'string')
      return err({ _tag: 'Configuration', message: 'E2EE key file JSON must contain a privateKey string.' })
    const derived = derivePublicKeyFromPrivateKey(parsed.privateKey)
    if (derived._tag === 'Err')
      return derived
    if (parsed.publicKey !== undefined) {
      if (typeof parsed.publicKey !== 'string' || !constantTimeStringEqual(parsed.publicKey.trim(), derived.value))
        return err({ _tag: 'Configuration', message: 'E2EE key file publicKey does not match privateKey.' })
    }
    return ok({
      publicKey: derived.value,
      privateKey: parsed.privateKey.trim(),
    })
  }

  const derived = derivePublicKeyFromPrivateKey(trimmed)
  if (derived._tag === 'Err')
    return derived
  return ok({
    publicKey: derived.value,
    privateKey: trimmed,
  })
}

async function readValidatedKeyFile(keyFilePath: string): Promise<Result<E2eeKeyPair, TaskFailure>> {
  const statRes = await lstat(keyFilePath).then(ok, (error: NodeJS.ErrnoException) => err<TaskFailure>({
    _tag: 'Configuration',
    message: `Failed to inspect E2EE key file "${keyFilePath}": ${error.message}`,
  }))
  if (statRes._tag === 'Err')
    return statRes
  if (statRes.value.isSymbolicLink() || !statRes.value.isFile())
    return err({ _tag: 'Authorization', message: `Refusing to read non-regular E2EE key file "${keyFilePath}".` })

  const contentRes = await readFile(keyFilePath, 'utf8').then(ok, (error: NodeJS.ErrnoException) => err<TaskFailure>({
    _tag: 'Configuration',
    message: `Failed to read E2EE key file "${keyFilePath}": ${error.message}`,
  }))
  if (contentRes._tag === 'Err')
    return contentRes
  return parseStoredKeyFileContent(contentRes.value)
}

/**
 * Loads an existing E2EE key pair from disk, returning `ok(null)` if the file does not exist.
 */
export async function loadE2eeKeyPair(keyFilePath: string): Promise<Result<E2eeKeyPair | null, TaskFailure>> {
  const statRes = await lstat(keyFilePath).then(ok, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT')
      return ok(null)
    return err<TaskFailure>({
      _tag: 'Configuration',
      message: `Failed to inspect E2EE key file "${keyFilePath}": ${error.message}`,
    })
  })
  if (statRes._tag === 'Err')
    return statRes
  if (statRes.value === null)
    return ok(null)
  return readValidatedKeyFile(keyFilePath)
}

/**
 * Atomically creates (`0o700` dir / `0o600` file) or loads and validates a persisted E2EE key pair.
 * Never overwrites an existing or malformed key file silently.
 */
export async function loadOrCreateE2eeKeyPair(
  keyFilePath: string,
): Promise<Result<{ keyPair: E2eeKeyPair, created: boolean }, TaskFailure>> {
  const dir = dirname(keyFilePath)
  const dirRes = await mkdir(dir, { recursive: true, mode: 0o700 })
    .then(() => chmod(dir, 0o700))
    .then(() => ok(undefined), (error: NodeJS.ErrnoException) => err<TaskFailure>({
      _tag: 'Configuration',
      message: `Failed to prepare E2EE key directory "${dir}": ${error.message}`,
    }))
  if (dirRes._tag === 'Err')
    return dirRes

  const keyPair = generateE2eeKeyPair()
  const serialized = `${JSON.stringify({ v: E2EE_ENVELOPE_VERSION, publicKey: keyPair.publicKey, privateKey: keyPair.privateKey }, null, 2)}\n`

  let fileHandle: Awaited<ReturnType<typeof open>> | null = null
  try {
    fileHandle = await open(keyFilePath, 'wx', 0o600)
    await fileHandle.writeFile(serialized, 'utf8')
    await fileHandle.chmod(0o600)
    await fileHandle.close()
    fileHandle = null
    return ok({ keyPair, created: true })
  }
  catch (error: unknown) {
    if (fileHandle) {
      await fileHandle.close().catch(() => {
        // Best-effort handle cleanup after failed exclusive create.
      })
    }
    const errno = error as NodeJS.ErrnoException | null
    if (errno?.code === 'EEXIST') {
      const existing = await readValidatedKeyFile(keyFilePath)
      if (existing._tag === 'Err')
        return existing
      return ok({ keyPair: existing.value, created: false })
    }
    const detail = error instanceof Error ? error.message : String(error)
    return err({ _tag: 'Configuration', message: `Failed to persist E2EE key file "${keyFilePath}": ${detail}` })
  }
}
