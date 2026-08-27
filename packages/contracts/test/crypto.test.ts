import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { decryptSecret, encryptSecret, generateClientState, secretsMatch, sha256Hex } from '../src/crypto.js';

const KEY = randomBytes(32).toString('hex');

describe('token envelope', () => {
  it('round-trips a secret', () => {
    const secret = 'refresh-token-value-with-unicode-£-€';
    expect(decryptSecret(encryptSecret(secret, KEY), KEY)).toBe(secret);
  });

  it('produces a different ciphertext each time (random IV)', () => {
    const a = encryptSecret('same', KEY);
    const b = encryptSecret('same', KEY);
    expect(a.equals(b)).toBe(false);
    expect(decryptSecret(a, KEY)).toBe(decryptSecret(b, KEY));
  });

  it('refuses a key of the wrong length', () => {
    expect(() => encryptSecret('x', 'abcd')).toThrow(/32 bytes of hex/);
  });

  it('rejects a tampered ciphertext rather than returning garbage', () => {
    const envelope = encryptSecret('secret', KEY);
    envelope[envelope.length - 1] ^= 0xff;
    expect(() => decryptSecret(envelope, KEY)).toThrow();
  });

  it('rejects a truncated envelope', () => {
    expect(() => decryptSecret(Buffer.alloc(8), KEY)).toThrow(/too short/);
  });

  it('fails to decrypt under a different key', () => {
    const other = randomBytes(32).toString('hex');
    expect(() => decryptSecret(encryptSecret('secret', KEY), other)).toThrow();
  });
});

describe('clientState comparison', () => {
  it('matches equal secrets and rejects unequal ones', () => {
    const state = generateClientState();
    expect(secretsMatch(sha256Hex(state), sha256Hex(state))).toBe(true);
    expect(secretsMatch(sha256Hex(state), sha256Hex(generateClientState()))).toBe(false);
  });

  it('compares secrets of differing length without throwing', () => {
    expect(secretsMatch('a', 'bbbbbbbbbbbbbbbb')).toBe(false);
  });

  it('generates a 256-bit secret', () => {
    expect(Buffer.from(generateClientState(), 'base64url')).toHaveLength(32);
  });
});
