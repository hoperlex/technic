import { createHash, randomBytes } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../../config';
import { decryptSso, encryptSso } from './crypto';

/**
 * The state of a su10 sign-in in flight, kept in the browser (ADR 0266, stage 3; prompt §2.1).
 *
 * **One cookie per `state`, not one cookie.** A person may open the sign-in in several tabs (the
 * form is on every tab that lost its session), and each tab returns to the callback with its own
 * `state`. A single cookie would hold only the last tab's verifier, and every other tab would fail
 * with a state error after the person had typed their password. So the cookie is named after the
 * state — `technic_oidc_<first 16 hex of sha256(state)>`, `__Host-` prefixed in production — and at
 * most {@link MAX_STATE_COOKIES} of them live at once, the oldest dropped.
 *
 * The value is AES-GCM encrypted (`SSO_ENCRYPTION_KEY`) with the cookie's own name as the AAD, so it
 * carries the PKCE verifier and the nonce without handing them to script, and a value cannot be
 * replayed under another state's name. `HttpOnly`, `SameSite=Lax` (the callback is a top-level
 * navigation from su10, which Lax lets through), `Path=/`, `Max-Age` ten minutes.
 */

export const STATE_COOKIE_MAX_AGE_S = 600;
export const MAX_STATE_COOKIES = 5;
const BASE = 'technic_oidc_';
const NAME_RE = /^(?:__Host-)?technic_oidc_[0-9a-f]{16}$/;

export interface LoginState {
  state: string;
  nonce: string;
  verifier: string;
  returnUrl: string;
  /** Epoch milliseconds; orders the cookies when one must be dropped. */
  createdAt: number;
}

export function newStateValue(): string {
  return randomBytes(24).toString('base64url');
}

function cookieNameFor(state: string): string {
  const hash = createHash('sha256').update(state).digest('hex').slice(0, 16);
  return `${config.isProd ? '__Host-' : ''}${BASE}${hash}`;
}

const cookieOptions = () =>
  ({
    httpOnly: true,
    secure: config.isProd,
    sameSite: 'lax',
    path: '/',
  }) as const;

function readJar(req: FastifyRequest): Record<string, string | undefined> {
  return (req.cookies ?? {}) as Record<string, string | undefined>;
}

/** Decrypts one state cookie by name; `null` for a value that is not ours or has expired. */
function open(name: string, value: string | undefined): LoginState | null {
  if (!value) return null;
  const plain = decryptSso(value, name);
  if (!plain) return null;
  try {
    const parsed = JSON.parse(plain) as Partial<LoginState>;
    if (
      typeof parsed.state !== 'string' ||
      typeof parsed.nonce !== 'string' ||
      typeof parsed.verifier !== 'string' ||
      typeof parsed.returnUrl !== 'string' ||
      typeof parsed.createdAt !== 'number'
    ) {
      return null;
    }
    if (Date.now() - parsed.createdAt > STATE_COOKIE_MAX_AGE_S * 1000) return null;
    return parsed as LoginState;
  } catch {
    return null;
  }
}

/**
 * The most the state cookies may weigh together, name and value, on the wire. Every request of the
 * browser carries all of them, and the limit of a header block is 8 KB at nginx; the session and CSRF
 * cookies and the rest of the portal's need room of their own. With `returnUrl` capped at 512 one
 * cookie is about 1 KB, so five fit with room to spare — this is the second belt, for the day a field
 * grows.
 */
export const MAX_STATE_COOKIES_BYTES = 4096;

/**
 * Sets the cookie of a new state and drops the oldest ones past the limits: at most
 * {@link MAX_STATE_COOKIES} of them and at most {@link MAX_STATE_COOKIES_BYTES} together, the new one
 * included. Cookies that no longer open (expired by the browser's clock or tampered with) are cleared
 * on the way: they only take room.
 */
export function startLoginState(req: FastifyRequest, reply: FastifyReply, fresh: LoginState): void {
  const name = cookieNameFor(fresh.state);
  const value = encryptSso(JSON.stringify(fresh), name);

  const alive: Array<{ name: string; createdAt: number; bytes: number }> = [];
  for (const [existing, raw] of Object.entries(readJar(req))) {
    if (!NAME_RE.test(existing)) continue;
    const state = open(existing, raw);
    if (state)
      alive.push({
        name: existing,
        createdAt: state.createdAt,
        bytes: existing.length + (raw?.length ?? 0),
      });
    else reply.clearCookie(existing, cookieOptions());
  }
  // Newest first: keep as many as both limits allow, with the new cookie's room reserved.
  alive.sort((a, b) => b.createdAt - a.createdAt);
  let used = name.length + value.length;
  let kept = 0;
  for (const old of alive) {
    if (kept + 1 < MAX_STATE_COOKIES && used + old.bytes <= MAX_STATE_COOKIES_BYTES) {
      kept += 1;
      used += old.bytes;
    } else {
      reply.clearCookie(old.name, cookieOptions());
    }
  }

  reply.setCookie(name, value, { ...cookieOptions(), maxAge: STATE_COOKIE_MAX_AGE_S });
}

/** The state this callback belongs to: its cookie is named by the `state` the browser brought back. */
export function readLoginState(req: FastifyRequest, state: string): LoginState | null {
  const name = cookieNameFor(state);
  const found = open(name, readJar(req)[name]);
  // The name only locates the cookie; the state inside must be the one asked for.
  return found && found.state === state ? found : null;
}

export function clearLoginState(reply: FastifyReply, state: string): void {
  reply.clearCookie(cookieNameFor(state), cookieOptions());
}
