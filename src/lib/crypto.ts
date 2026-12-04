/**
 * Field-level encryption for the few columns that hold something a leaked
 * database row must not reveal — today, a lawyer's bank account number.
 *
 * AES-256-GCM: authenticated, so a tampered ciphertext fails to decrypt rather
 * than returning plausible garbage. The stored form is
 *
 *     v1:<iv>:<tag>:<data>        (each part base64)
 *
 * The version prefix is there so the scheme can change later without having to
 * guess how any given value was written. Base64 never contains ':', so a plain
 * split on ':' is unambiguous.
 *
 * The key is read lazily, not at import, so the service still starts where this
 * is unused — but any attempt to encrypt or decrypt without a valid key fails
 * loudly rather than storing something it cannot read back.
 */

import crypto from 'crypto'

const ALGO = 'aes-256-gcm'
const VERSION = 'v1'
const IV_BYTES = 12 // 96-bit nonce — the size GCM is defined for

/** The 32-byte key, decoded from the base64 in FIELD_ENCRYPTION_KEY. */
function key(): Buffer {
  const raw = process.env.FIELD_ENCRYPTION_KEY
  if (!raw) {
    throw new Error('FIELD_ENCRYPTION_KEY is not set — cannot encrypt or decrypt stored fields')
  }
  const buf = Buffer.from(raw, 'base64')
  if (buf.length !== 32) {
    throw new Error('FIELD_ENCRYPTION_KEY must decode to 32 bytes (a base64-encoded 256-bit key)')
  }
  return buf
}

/** Encrypts a UTF-8 string to the stored `v1:iv:tag:data` form. */
export function encryptField(plaintext: string): string {
  const iv = crypto.randomBytes(IV_BYTES)
  const cipher = crypto.createCipheriv(ALGO, key(), iv)
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return [VERSION, iv.toString('base64'), tag.toString('base64'), data.toString('base64')].join(':')
}

/**
 * Decrypts a `v1:iv:tag:data` value. Throws if the format is wrong, the key is
 * wrong, or the ciphertext or tag was altered — a forged value never decodes to
 * a usable account number.
 */
export function decryptField(payload: string): string {
  const parts = payload.split(':')
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new Error('Unrecognised ciphertext format')
  }
  const [, ivB64, tagB64, dataB64] = parts
  const decipher = crypto.createDecipheriv(ALGO, key(), Buffer.from(ivB64, 'base64'))
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'))
  return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8')
}

/** True when a stored value is in the encrypted form this module writes. */
export function isEncrypted(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.startsWith(`${VERSION}:`) && value.split(':').length === 4
}

/**
 * The last four digits of an account number, for display and storage alongside
 * the ciphertext — so a screen can show "••••6411" without anything decrypting
 * the real number. Non-digits are ignored so spacing cannot change the result.
 */
export function last4(accountNumber: string): string {
  return accountNumber.replace(/\D/g, '').slice(-4)
}
