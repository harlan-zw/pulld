import type { KeyObject } from 'node:crypto'
import type { Result, TaskFailure } from './types.ts'
import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, lstat, mkdir, open, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { err, isPlainObject, ok } from './types.ts'

export const E2EE_PUBLIC_KEY_PREFIX = 'pulld_pk_v1.'
export const E2EE_PRIVATE_KEY_PREFIX = 'pulld_sk_v1.'
export const E2EE_ENVELOPE_VERSION = 1 as const
export const E2EE_ENVELOPE_ALG = 'x25519-hkdf-sha256-aes256gcm' as const
export const SNAPSHOT_E2EE_MAGIC = 'PULLD_E2EE_V1\n'

const HKDF_INFO_PREFIX = 'pulld-e2ee-v1:'
const MAX_AAD_BYTES = 1024
const KEY_BYTES = 32
const IV_BYTES = 12
const TAG_BYTES = 16
const BASE64URL_RE = /^[\w-]*$/
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')
const MAGIC_BYTES = Buffer.from(SNAPSHOT_E2EE_MAGIC, 'utf8')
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

const toBuf = (b: Uint8Array): Buffer => Buffer.from(b.buffer, b.byteOffset, b.byteLength)
const encodeB64u = (b: Uint8Array): string => toBuf(b).toString('base64url')

function decodeB64uStrict(segment: string): Uint8Array | null {
  if (!BASE64URL_RE.test(segment))
    return null
  const buf = Buffer.from(segment, 'base64url')
  if (buf.toString('base64url') !== segment)
    return null
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

function isAllZero(bytes: Uint8Array): boolean {
  let acc = 0
  for (let i = 0; i < bytes.length; i++)
    acc |= bytes[i] ?? 0
  return acc === 0
}

function constantTimeStrEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  return ba.byteLength === bb.byteLength && timingSafeEqual(ba, bb)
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

function importRawKey(raw: Uint8Array, kind: 'public' | 'private'): Result<KeyObject, TaskFailure> {
  if (raw.byteLength !== KEY_BYTES || isAllZero(raw))
    return err({ _tag: 'Configuration', message: `Invalid X25519 ${kind} key bytes.` })
  try {
    return kind === 'public'
      ? ok(createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, toBuf(raw)]), format: 'der', type: 'spki' }))
      : ok(createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, toBuf(raw)]), format: 'der', type: 'pkcs8' }))
  }
  catch {
    return err({ _tag: 'Configuration', message: `Failed to parse X25519 ${kind} key.` })
  }
}

const exportRawPub = (k: KeyObject): Uint8Array => new Uint8Array((k.export({ format: 'der', type: 'spki' }) as Buffer).subarray(X25519_SPKI_PREFIX.byteLength))
const exportRawPriv = (k: KeyObject): Uint8Array => new Uint8Array((k.export({ format: 'der', type: 'pkcs8' }) as Buffer).subarray(X25519_PKCS8_PREFIX.byteLength))

function deriveAesKey(sharedSecret: Uint8Array, epkRaw: Uint8Array, recipientPubRaw: Uint8Array, aad: string): Buffer {
  return Buffer.from(hkdfSync('sha256', sharedSecret, Buffer.concat([toBuf(epkRaw), toBuf(recipientPubRaw)]), Buffer.from(`${HKDF_INFO_PREFIX}${aad}`, 'utf8'), KEY_BYTES))
}

function parsePrefixedKey(raw: string, prefix: string, label: string): Result<Uint8Array, TaskFailure> {
  if (typeof raw !== 'string')
    return err({ _tag: 'Configuration', message: `E2EE ${label} key must be a string.` })
  const trimmed = raw.trim()
  if (!trimmed.startsWith(prefix))
    return err({ _tag: 'Configuration', message: `E2EE ${label} key must start with "${prefix}".` })
  const body = trimmed.slice(prefix.length)
  if (!body)
    return err({ _tag: 'Configuration', message: `E2EE ${label} key is empty.` })
  const bytes = decodeB64uStrict(body)
  if (!bytes || bytes.byteLength !== KEY_BYTES || isAllZero(bytes))
    return err({ _tag: 'Configuration', message: `E2EE ${label} key must encode a valid 32-byte X25519 ${label} key.` })
  return ok(bytes)
}

export function generateE2eeKeyPair(): E2eeKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('x25519')
  return {
    publicKey: `${E2EE_PUBLIC_KEY_PREFIX}${encodeB64u(exportRawPub(publicKey))}`,
    privateKey: `${E2EE_PRIVATE_KEY_PREFIX}${encodeB64u(exportRawPriv(privateKey))}`,
  }
}

export const parseE2eePublicKey = (raw: string): Result<Uint8Array, TaskFailure> => parsePrefixedKey(raw, E2EE_PUBLIC_KEY_PREFIX, 'public')
export const parseE2eePrivateKey = (raw: string): Result<Uint8Array, TaskFailure> => parsePrefixedKey(raw, E2EE_PRIVATE_KEY_PREFIX, 'private')

export function derivePublicKeyFromPrivateKey(privateKey: string): Result<string, TaskFailure> {
  const privBytes = parseE2eePrivateKey(privateKey)
  if (privBytes._tag === 'Err')
    return privBytes
  const privObj = importRawKey(privBytes.value, 'private')
  if (privObj._tag === 'Err')
    return privObj
  try {
    return ok(`${E2EE_PUBLIC_KEY_PREFIX}${encodeB64u(exportRawPub(createPublicKey(privObj.value)))}`)
  }
  catch {
    return err({ _tag: 'Configuration', message: 'Failed to derive X25519 public key from private key.' })
  }
}

export function isSealedEnvelope(value: unknown): value is SealedEnvelope {
  if (!isPlainObject(value) || value._tag !== 'SealedEnvelope' || value.v !== E2EE_ENVELOPE_VERSION || value.alg !== E2EE_ENVELOPE_ALG)
    return false
  if (typeof value.epk !== 'string' || typeof value.iv !== 'string' || typeof value.tag !== 'string' || typeof value.aad !== 'string' || typeof value.ct !== 'string')
    return false
  if (value.aad.length === 0 || Buffer.byteLength(value.aad, 'utf8') > MAX_AAD_BYTES)
    return false
  const epk = decodeB64uStrict(value.epk)
  const iv = decodeB64uStrict(value.iv)
  const tag = decodeB64uStrict(value.tag)
  return Boolean(epk && epk.byteLength === KEY_BYTES && !isAllZero(epk) && iv && iv.byteLength === IV_BYTES && tag && tag.byteLength === TAG_BYTES && decodeB64uStrict(value.ct) !== null)
}

export function sealBytes(plaintext: Uint8Array, recipientPublicKey: string, aad: string): Result<SealedEnvelope, TaskFailure> {
  const validAad = validateAad(aad, 'AAD')
  if (validAad._tag === 'Err')
    return validAad
  const pubRaw = parseE2eePublicKey(recipientPublicKey)
  if (pubRaw._tag === 'Err')
    return pubRaw
  const pubObj = importRawKey(pubRaw.value, 'public')
  if (pubObj._tag === 'Err')
    return pubObj

  const eph = generateKeyPairSync('x25519')
  const epkRaw = exportRawPub(eph.publicKey)
  let shared: Buffer
  try {
    shared = diffieHellman({ privateKey: eph.privateKey, publicKey: pubObj.value })
  }
  catch {
    return err({ _tag: 'Authorization', message: 'Failed to compute X25519 shared secret.' })
  }
  if (shared.byteLength !== KEY_BYTES || isAllZero(shared))
    return err({ _tag: 'Authorization', message: 'Rejected low-order X25519 recipient public key.' })

  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', deriveAesKey(shared, epkRaw, pubRaw.value, validAad.value), iv)
  cipher.setAAD(Buffer.from(validAad.value, 'utf8'))
  const ctBuf = Buffer.concat([cipher.update(toBuf(plaintext)), cipher.final()])
  return ok({
    _tag: 'SealedEnvelope',
    v: E2EE_ENVELOPE_VERSION,
    alg: E2EE_ENVELOPE_ALG,
    epk: encodeB64u(epkRaw),
    iv: encodeB64u(iv),
    tag: encodeB64u(cipher.getAuthTag()),
    aad: validAad.value,
    ct: encodeB64u(ctBuf),
  })
}

export function openBytes(envelope: unknown, recipientPrivateKey: string, expectedAad: string): Result<Uint8Array, TaskFailure> {
  const validAad = validateAad(expectedAad, 'Expected AAD')
  if (validAad._tag === 'Err')
    return validAad
  if (!isSealedEnvelope(envelope))
    return err({ _tag: 'Authorization', message: 'Invalid or malformed E2EE sealed envelope.' })
  if (!constantTimeStrEqual(envelope.aad, validAad.value))
    return err({ _tag: 'Authorization', message: 'E2EE envelope context (AAD) mismatch.' })

  const privRaw = parseE2eePrivateKey(recipientPrivateKey)
  if (privRaw._tag === 'Err')
    return privRaw
  const privObj = importRawKey(privRaw.value, 'private')
  if (privObj._tag === 'Err')
    return privObj

  let recipientPubRaw: Uint8Array
  try {
    recipientPubRaw = exportRawPub(createPublicKey(privObj.value))
  }
  catch {
    return err({ _tag: 'Configuration', message: 'Failed to derive recipient public key from private key.' })
  }

  const epkRaw = decodeB64uStrict(envelope.epk)
  const ivRaw = decodeB64uStrict(envelope.iv)
  const tagRaw = decodeB64uStrict(envelope.tag)
  const ctRaw = decodeB64uStrict(envelope.ct)
  if (!epkRaw || !ivRaw || !tagRaw || !ctRaw)
    return err({ _tag: 'Authorization', message: 'Invalid base64url encoding in E2EE sealed envelope.' })
  const epkObj = importRawKey(epkRaw, 'public')
  if (epkObj._tag === 'Err')
    return err({ _tag: 'Authorization', message: 'Invalid ephemeral X25519 public key in E2EE envelope.' })

  let shared: Buffer
  try {
    shared = diffieHellman({ privateKey: privObj.value, publicKey: epkObj.value })
  }
  catch {
    return err({ _tag: 'Authorization', message: 'Failed to derive X25519 shared secret for E2EE envelope.' })
  }
  if (shared.byteLength !== KEY_BYTES || isAllZero(shared))
    return err({ _tag: 'Authorization', message: 'Rejected low-order ephemeral X25519 public key.' })

  try {
    const decipher = createDecipheriv('aes-256-gcm', deriveAesKey(shared, epkRaw, recipientPubRaw, validAad.value), ivRaw)
    decipher.setAAD(Buffer.from(validAad.value, 'utf8'))
    decipher.setAuthTag(tagRaw)
    const plain = Buffer.concat([decipher.update(ctRaw), decipher.final()])
    return ok(new Uint8Array(plain.buffer, plain.byteOffset, plain.byteLength))
  }
  catch {
    return err({ _tag: 'Authorization', message: 'Failed to decrypt E2EE envelope: authentication tag or key mismatch.' })
  }
}

export function sealJson(value: unknown, recipientPublicKey: string, aad: string): Result<SealedEnvelope, TaskFailure> {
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

export function openJson(envelope: unknown, recipientPrivateKey: string, expectedAad: string): Result<unknown, TaskFailure> {
  const opened = openBytes(envelope, recipientPrivateKey, expectedAad)
  if (opened._tag === 'Err')
    return opened
  try {
    return ok(JSON.parse(utf8Decoder.decode(opened.value)) as unknown)
  }
  catch {
    return err({ _tag: 'Permanent', message: 'Decrypted E2EE payload is not valid UTF-8 JSON.' })
  }
}

export const formatSnapshotAad = (jobId: string, repository: string): string => `pulld:snapshot:v1:${jobId.trim()}:${repository.trim().toLowerCase()}`
export const encodeSealedSnapshot = (envelope: SealedEnvelope): Buffer => Buffer.concat([MAGIC_BYTES, Buffer.from(JSON.stringify(envelope), 'utf8')])

export function isSealedSnapshotBuffer(bytes: Uint8Array): boolean {
  if (bytes.byteLength < MAGIC_BYTES.byteLength)
    return false
  for (let i = 0; i < MAGIC_BYTES.byteLength; i++) {
    if (bytes[i] !== MAGIC_BYTES[i])
      return false
  }
  return true
}

export function decodeSealedSnapshot(bytes: Uint8Array): Result<SealedEnvelope, TaskFailure> {
  if (!isSealedSnapshotBuffer(bytes))
    return err({ _tag: 'Configuration', message: 'Snapshot buffer does not carry the PULLD_E2EE_V1 header.' })
  let parsed: unknown
  try {
    parsed = JSON.parse(utf8Decoder.decode(bytes.subarray(MAGIC_BYTES.byteLength))) as unknown
  }
  catch {
    return err({ _tag: 'Authorization', message: 'Encrypted snapshot envelope contains invalid UTF-8 JSON.' })
  }
  if (!isSealedEnvelope(parsed))
    return err({ _tag: 'Authorization', message: 'Encrypted snapshot envelope failed schema validation.' })
  return ok(parsed)
}

export function resolveDefaultE2eeKeyPath(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_CONFIG_HOME?.trim()
  return xdg ? join(xdg, 'pulld', 'e2ee.key') : join(env.HOME?.trim() || homedir(), '.config', 'pulld', 'e2ee.key')
}

function parseStoredKeyFile(raw: string): Result<E2eeKeyPair, TaskFailure> {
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
    if (parsed.publicKey !== undefined && (typeof parsed.publicKey !== 'string' || !constantTimeStrEqual(parsed.publicKey.trim(), derived.value)))
      return err({ _tag: 'Configuration', message: 'E2EE key file publicKey does not match privateKey.' })
    return ok({ publicKey: derived.value, privateKey: parsed.privateKey.trim() })
  }
  const derived = derivePublicKeyFromPrivateKey(trimmed)
  return derived._tag === 'Err' ? derived : ok({ publicKey: derived.value, privateKey: trimmed })
}

async function readValidatedKeyFile(keyFilePath: string): Promise<Result<E2eeKeyPair, TaskFailure>> {
  const st = await lstat(keyFilePath).then(ok, (e: NodeJS.ErrnoException) => err<TaskFailure>({ _tag: 'Configuration', message: `Failed to inspect E2EE key file "${keyFilePath}": ${e.message}` }))
  if (st._tag === 'Err')
    return st
  if (st.value.isSymbolicLink() || !st.value.isFile())
    return err({ _tag: 'Authorization', message: `Refusing to read non-regular E2EE key file "${keyFilePath}".` })
  const text = await readFile(keyFilePath, 'utf8').then(ok, (e: NodeJS.ErrnoException) => err<TaskFailure>({ _tag: 'Configuration', message: `Failed to read E2EE key file "${keyFilePath}": ${e.message}` }))
  return text._tag === 'Err' ? text : parseStoredKeyFile(text.value)
}

export async function loadE2eeKeyPair(keyFilePath: string): Promise<Result<E2eeKeyPair | null, TaskFailure>> {
  const st = await lstat(keyFilePath).then(ok, (e: NodeJS.ErrnoException) => e.code === 'ENOENT' ? ok(null) : err<TaskFailure>({ _tag: 'Configuration', message: `Failed to inspect E2EE key file "${keyFilePath}": ${e.message}` }))
  if (st._tag === 'Err' || st.value === null)
    return st
  return readValidatedKeyFile(keyFilePath)
}

export async function loadOrCreateE2eeKeyPair(keyFilePath: string): Promise<Result<{ keyPair: E2eeKeyPair, created: boolean }, TaskFailure>> {
  const dir = dirname(keyFilePath)
  const dirRes = await mkdir(dir, { recursive: true, mode: 0o700 })
    .then(() => chmod(dir, 0o700))
    .then(() => ok(undefined), (e: NodeJS.ErrnoException) => err<TaskFailure>({ _tag: 'Configuration', message: `Failed to prepare E2EE key directory "${dir}": ${e.message}` }))
  if (dirRes._tag === 'Err')
    return dirRes

  const keyPair = generateE2eeKeyPair()
  const serialized = `${JSON.stringify({ v: E2EE_ENVELOPE_VERSION, publicKey: keyPair.publicKey, privateKey: keyPair.privateKey }, null, 2)}\n`
  let fh: Awaited<ReturnType<typeof open>> | null = null
  try {
    fh = await open(keyFilePath, 'wx', 0o600)
    await fh.writeFile(serialized, 'utf8')
    await fh.chmod(0o600)
    await fh.close()
    fh = null
    return ok({ keyPair, created: true })
  }
  catch (error: unknown) {
    if (fh) {
      await fh.close().catch(() => {
        // Best-effort cleanup after failed exclusive create.
      })
    }
    if ((error as NodeJS.ErrnoException | null)?.code === 'EEXIST') {
      const existing = await readValidatedKeyFile(keyFilePath)
      return existing._tag === 'Err' ? existing : ok({ keyPair: existing.value, created: false })
    }
    return err({ _tag: 'Configuration', message: `Failed to persist E2EE key file "${keyFilePath}": ${error instanceof Error ? error.message : String(error)}` })
  }
}
