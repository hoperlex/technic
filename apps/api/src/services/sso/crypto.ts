import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { config } from '../../config';
import { decodeBase64Strict } from '../../lib/sso-env';

/**
 * AES-256-GCM for what the su10 sign-in keeps outside the browser's reach: the state cookies and the
 * refresh and id tokens stored on a session row (ADR 0266, stage 3).
 *
 * **The additional authenticated data is the binding, not decoration.** A stored token is encrypted
 * with the session's id as AAD, so a value copied from one row into another (a leaked dump edited by
 * hand, a bug that swaps columns) fails the tag check instead of opening somebody else's su10
 * session. The state cookie is bound to its own name in the same way: a cookie value cannot be
 * replayed under another `state`'s name.
 *
 * Format: `v1.<base64url(iv ‖ ciphertext ‖ tag)>`, a fresh 12-byte IV per value. The version prefix
 * is the room to change the algorithm without guessing what an old value is.
 */

const VERSION = 'v1.';
const IV_BYTES = 12;
const TAG_BYTES = 16;

function key(): Buffer {
  const raw = decodeBase64Strict(config.sso.oidc.encryptionKey);
  // `config` has refused anything but 32 bytes at start; this is the guard for a caller that
  // reaches here with su10 off, which would otherwise encrypt with an empty key.
  if (!raw || raw.length !== 32) throw new Error('SSO_ENCRYPTION_KEY не задан');
  return raw;
}

export function encryptSso(plain: string, aad: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return VERSION + Buffer.concat([iv, body, cipher.getAuthTag()]).toString('base64url');
}

/** `null` for anything that is not a value this key and this AAD produced: never throws on input. */
export function decryptSso(value: string, aad: string): string | null {
  if (!value.startsWith(VERSION)) return null;
  try {
    const raw = Buffer.from(value.slice(VERSION.length), 'base64url');
    if (raw.length < IV_BYTES + TAG_BYTES) return null;
    const decipher = createDecipheriv('aes-256-gcm', key(), raw.subarray(0, IV_BYTES));
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
    return Buffer.concat([
      decipher.update(raw.subarray(IV_BYTES, raw.length - TAG_BYTES)),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    return null;
  }
}
