/**
 * AES-256-GCM token envelope, manifest section 7.3.
 * Stored layout: iv (12 bytes) || ciphertext || tag (16 bytes).
 * Implemented once here and imported by both the worker and the web app.
 */
import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual, createHash } from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

function toKey(hexKey: string): Buffer {
  const key = Buffer.from(hexKey, 'hex');
  if (key.length !== KEY_BYTES) {
    throw new Error(`TOKEN_ENCRYPTION_KEY must be ${KEY_BYTES} bytes of hex, got ${key.length}`);
  }
  return key;
}

export function encryptSecret(plaintext: string, hexKey: string): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, toKey(hexKey), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, ciphertext, cipher.getAuthTag()]);
}

export function decryptSecret(envelope: Buffer, hexKey: string): string {
  if (envelope.length < IV_BYTES + TAG_BYTES) {
    throw new Error('Ciphertext envelope is too short to contain an IV and a tag');
  }
  const iv = envelope.subarray(0, IV_BYTES);
  const tag = envelope.subarray(envelope.length - TAG_BYTES);
  const ciphertext = envelope.subarray(IV_BYTES, envelope.length - TAG_BYTES);
  const decipher = createDecipheriv(ALGORITHM, toKey(hexKey), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

/** SHA-256 hex digest. Used for body hashes and clientState comparison. */
export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/**
 * Constant-time comparison of two secrets via their digests, so that inputs of
 * differing length do not leak through the length check (manifest 7.6 step 3).
 */
export function secretsMatch(a: string, b: string): boolean {
  const da = createHash('sha256').update(a, 'utf8').digest();
  const db = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(da, db);
}

/** A per-mailbox 256-bit clientState secret. */
export function generateClientState(): string {
  return randomBytes(32).toString('base64url');
}
