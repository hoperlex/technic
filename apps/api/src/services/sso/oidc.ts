import { createHash, randomBytes } from 'node:crypto';
import {
  createLocalJWKSet,
  errors as joseErrors,
  jwtVerify,
  type JSONWebKeySet,
  type JWTPayload,
} from 'jose';
import { config } from '../../config';
import { logger } from '../../logger';

/**
 * The OIDC client of the su10 sign-in (ADR 0266, stage 3): discovery, the authorization URL, the
 * token endpoint (code and refresh grants), and the verification of what comes back.
 *
 * **jose and `fetch`, not `openid-client`.** The portal is a confidential client of one realm and
 * uses three calls; what it needs beyond them is exactly what a library hides — which failures
 * count towards the circuit breaker (network, timeout, 5xx; never `invalid_grant`), which end a
 * session and which only delay the recheck, and no network wait while a database client is held.
 * `openid-client` would still leave the access token's signature, `azp` and role to this file, and
 * it checks an id_token's claims but not its signature; here both tokens go through one JWKS
 * verification. One dependency fewer on the path that every request of a su10 session crosses.
 *
 * **Never throws for a Keycloak that is merely down:** {@link KcError} carries a kind, and the
 * callers decide (the callback redirects to `/login?sso_error=…`, the recheck serves the session
 * until `OIDC_MAX_OFFLINE_SEC`). Error messages carry the step and a status, nothing from a
 * response body or a token.
 *
 * `fetch` is looked up at call time, so tests replace it with `vi.stubGlobal`.
 */

/** Every call to Keycloak is cut at this: a request must never wait longer on the network. */
export const KC_HTTP_TIMEOUT_MS = 5_000;
const DISCOVERY_RETRY_MS = 10_000;
/** An unknown `kid` refetches the key set, but never more often than this. */
const JWKS_REFETCH_MIN_MS = 10_000;
const BREAKER_FAILURES = 5;
const BREAKER_OPEN_MS = 60_000;
const CLOCK_TOLERANCE_S = 10;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type KcErrorKind =
  /** Network, timeout, 5xx, or discovery not reached: Keycloak cannot answer. Feeds the breaker. */
  | 'unreachable'
  /** The refresh token is dead (`invalid_grant`): the su10 session ended. An answer, not a failure. */
  | 'invalid_grant'
  /** Keycloak answered something the client cannot use (4xx other than the above, malformed body). */
  | 'rejected'
  /** A token failed verification (signature, `iss`, `aud`, `azp`, `exp`, `sub`, `nonce`). */
  | 'invalid_token';

export class KcError extends Error {
  constructor(
    readonly kind: KcErrorKind,
    detail: string,
  ) {
    super(`${kind}: ${detail}`);
    this.name = 'KcError';
  }
}

// ── The issuer, compared the one way everywhere ──

/** One trailing slash stripped: Keycloak signs `iss` without it, and an operator may write it. */
export function normalizeIssuer(value: string): string {
  return value.replace(/\/$/, '');
}

const ISSUER = (): string => normalizeIssuer(config.sso.oidc.issuer);

/** The `iss` values a token of this realm may carry (jose matches `issuer` against any of them). */
const acceptedIssuers = (): string[] => [ISSUER(), `${ISSUER()}/`];

// ── Circuit breaker ──

let consecutiveFailures = 0;
let breakerOpenUntil = 0;

/** Open after a run of failures: no call to Keycloak is made for a minute (plan §6, «Recheck»). */
export function breakerOpen(now: number = Date.now()): boolean {
  return now < breakerOpenUntil;
}

function noteFailure(): void {
  consecutiveFailures += 1;
  if (consecutiveFailures >= BREAKER_FAILURES) {
    breakerOpenUntil = Date.now() + BREAKER_OPEN_MS;
    logger.warn('Единый вход: Keycloak не отвечает, перепроверки приостановлены на минуту');
  }
}

function noteSuccess(): void {
  consecutiveFailures = 0;
  breakerOpenUntil = 0;
}

/**
 * One HTTP call. Only «could not get an answer» counts as a failure: a network error, the 5 s
 * timeout, a 5xx. Any other status is an answer (even a refusal) and clears the run. Redirects are
 * not followed: the token endpoint receives the client secret and must not be redirected away.
 */
async function kcFetch(url: string, init: RequestInit): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      redirect: 'manual',
      signal: AbortSignal.timeout(KC_HTTP_TIMEOUT_MS),
    });
  } catch (cause) {
    noteFailure();
    throw new KcError('unreachable', `network (${cause instanceof Error ? cause.name : 'error'})`);
  }
  if (res.status >= 500) {
    noteFailure();
    throw new KcError('unreachable', `HTTP ${res.status}`);
  }
  noteSuccess();
  return res;
}

// ── Discovery ──

export interface Discovery {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  endSessionEndpoint: string | null;
  /** RFC 9207: the authorization response carries `iss`, and the callback then insists on it. */
  issParameterSupported: boolean;
}

let discovery: Discovery | null = null;
let discoveryAttemptAt = 0;
let discoveryInFlight: Promise<Discovery | null> | null = null;

const isHttpUrl = (value: unknown): value is string => {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || (!config.isProd && url.protocol === 'http:');
  } catch {
    return false;
  }
};

async function fetchDiscovery(): Promise<Discovery> {
  const res = await kcFetch(`${ISSUER()}/.well-known/openid-configuration`, {
    headers: { accept: 'application/json' },
  });
  if (res.status !== 200) throw new KcError('rejected', `discovery HTTP ${res.status}`);
  const doc = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!doc || typeof doc.issuer !== 'string') throw new KcError('rejected', 'discovery body');
  // The client secret is about to be sent to the address this document names.
  if (normalizeIssuer(doc.issuer) !== ISSUER()) throw new KcError('rejected', 'discovery issuer');
  if (
    !isHttpUrl(doc.authorization_endpoint) ||
    !isHttpUrl(doc.token_endpoint) ||
    !isHttpUrl(doc.jwks_uri)
  ) {
    throw new KcError('rejected', 'discovery endpoints');
  }
  return {
    issuer: ISSUER(),
    authorizationEndpoint: doc.authorization_endpoint,
    tokenEndpoint: doc.token_endpoint,
    jwksUri: doc.jwks_uri,
    endSessionEndpoint: isHttpUrl(doc.end_session_endpoint) ? doc.end_session_endpoint : null,
    issParameterSupported: doc.authorization_response_iss_parameter_supported === true,
  };
}

/**
 * The discovery document, fetched on demand and kept for the life of the process. `null` when the
 * sign-in group is off or Keycloak could not be reached; after a failure the next attempt waits
 * {@link DISCOVERY_RETRY_MS}, and parallel callers share one request. **Never throws:** an
 * unreachable discovery at start must not stop the API (plan A8), it only keeps the su10 button off.
 */
export async function ensureDiscovery(): Promise<Discovery | null> {
  if (!config.sso.oidc.configured) return null;
  if (discovery) return discovery;
  if (discoveryInFlight) return discoveryInFlight;
  if (Date.now() - discoveryAttemptAt < DISCOVERY_RETRY_MS) return null;
  discoveryAttemptAt = Date.now();
  discoveryInFlight = fetchDiscovery()
    .then((doc) => {
      discovery = doc;
      return doc;
    })
    .catch((cause: unknown) => {
      logger.warn(
        { reason: cause instanceof KcError ? cause.message : 'error' },
        'Единый вход: discovery недоступен, кнопка выключена до следующей попытки',
      );
      return null;
    })
    .finally(() => {
      discoveryInFlight = null;
    });
  return discoveryInFlight;
}

/** Whether discovery has been reached in this process (readiness and `GET /auth/sso`). */
export function discoveryReached(): boolean {
  return discovery !== null;
}

// ── Keys ──

let jwks: JSONWebKeySet | null = null;
let jwksFetchedAt = 0;

async function loadJwks(): Promise<JSONWebKeySet> {
  const d = discovery ?? (await ensureDiscovery());
  if (!d) throw new KcError('unreachable', 'discovery not reached');
  const res = await kcFetch(d.jwksUri, { headers: { accept: 'application/json' } });
  if (res.status !== 200) throw new KcError('rejected', `jwks HTTP ${res.status}`);
  const body = (await res.json().catch(() => null)) as JSONWebKeySet | null;
  if (!body || !Array.isArray(body.keys)) throw new KcError('rejected', 'jwks body');
  jwks = body;
  jwksFetchedAt = Date.now();
  return body;
}

/**
 * The signature, `iss`, `exp` and the presence of `exp`, `iat` and `sub` — everything about a token
 * that does not depend on WHICH client it is for. The audience is judged by the callers, because the
 * access token's answer to «is `aud` the client?» depends on the role (see {@link verifyAccessToken}).
 */
async function verifyJwt(token: string): Promise<JWTPayload> {
  const options = {
    issuer: acceptedIssuers(),
    algorithms: ['RS256'],
    clockTolerance: CLOCK_TOLERANCE_S,
    // A token with no expiry, issue time or subject is not a token this realm signs; jose does not
    // insist on them by itself, and a missing `exp` would otherwise be a token that never ends.
    requiredClaims: ['exp', 'iat', 'sub'],
  };
  const set = jwks ?? (await loadJwks());
  try {
    return (await jwtVerify(token, createLocalJWKSet(set), options)).payload;
  } catch (first) {
    // An unknown `kid` is the realm's key rotation: read the key set again, once, but never more
    // often than {@link JWKS_REFETCH_MIN_MS} — a stream of forged `kid`s must not turn into a
    // stream of requests to Keycloak.
    if (
      first instanceof joseErrors.JWKSNoMatchingKey &&
      Date.now() - jwksFetchedAt >= JWKS_REFETCH_MIN_MS
    ) {
      const fresh = await loadJwks();
      try {
        return (await jwtVerify(token, createLocalJWKSet(fresh), options)).payload;
      } catch {
        throw new KcError('invalid_token', 'verification');
      }
    }
    throw new KcError('invalid_token', 'verification');
  }
}

/** Whether the token's `aud` (a string or an array) names this portal's client. */
function audienceHasClient(payload: JWTPayload): boolean {
  const aud = payload.aud;
  const clientId = config.sso.oidc.clientId;
  return Array.isArray(aud) ? aud.includes(clientId) : aud === clientId;
}

export interface AccessClaims {
  subject: string;
  hasAccess: boolean;
  email: string;
  emailVerified: boolean;
  sid: string | null;
}

/**
 * The access token, as the standard demands: RS256 by the realm's keys, `iss`, `exp`, `azp` equal to
 * the client, a UUID `sub`, and `aud` containing the client. The role is read here and nothing else
 * of the token is trusted for permissions: the portal's own roles come from its database.
 *
 * **The audience is judged after the role, on purpose.** Keycloak's audience resolve adds a client
 * to `aud` only for a user who holds a role of that client, so the access token of a person WITHOUT
 * `auto:access` has an `aud` that lacks `auto` — and that is the ordinary «no access» case, which the
 * callback must send to `/no-access` and the recheck must answer 403, not a verification failure.
 * Signature, issuer, expiry and `azp` are checked first, so such a token is still known to be the
 * realm's, for this client; then:
 *
 *   - `aud` has the client: normal, the role decides `hasAccess`;
 *   - `aud` lacks it and the token carries NO access role: `hasAccess: false` — no access;
 *   - `aud` lacks it and the token DOES carry the role: a token that contradicts itself, which only a
 *     forgery or a misconfigured mapper produces — `invalid_token`.
 */
export async function verifyAccessToken(token: string): Promise<AccessClaims> {
  const payload = await verifyJwt(token);
  const clientId = config.sso.oidc.clientId;
  if (payload.azp !== clientId) throw new KcError('invalid_token', 'azp');
  if (typeof payload.sub !== 'string' || !UUID_RE.test(payload.sub)) {
    throw new KcError('invalid_token', 'sub');
  }
  const resource = payload.resource_access as Record<string, { roles?: unknown }> | undefined;
  const roles = resource?.[clientId]?.roles;
  const hasRole = Array.isArray(roles) && roles.includes(config.sso.oidc.accessRole);
  if (!audienceHasClient(payload) && hasRole) throw new KcError('invalid_token', 'aud');
  return {
    subject: payload.sub.toLowerCase(),
    hasAccess: hasRole,
    email: typeof payload.email === 'string' ? payload.email : '',
    emailVerified: payload.email_verified === true,
    sid: typeof payload.sid === 'string' ? payload.sid : null,
  };
}

export interface IdClaims {
  subject: string;
  email: string;
  emailVerified: boolean;
  fullName: string;
  sid: string | null;
}

/** The id_token: signature and `iss`/`aud`/`exp` like the access token, plus the login's `nonce`. */
export async function verifyIdToken(token: string, nonce: string | null): Promise<IdClaims> {
  const payload = await verifyJwt(token);
  // An id_token is always for the client that asked for it: no role-dependent audience here.
  if (!audienceHasClient(payload)) throw new KcError('invalid_token', 'aud');
  if (typeof payload.sub !== 'string' || !UUID_RE.test(payload.sub)) {
    throw new KcError('invalid_token', 'sub');
  }
  if (payload.azp !== undefined && payload.azp !== config.sso.oidc.clientId) {
    throw new KcError('invalid_token', 'azp');
  }
  if (nonce !== null && payload.nonce !== nonce) throw new KcError('invalid_token', 'nonce');
  const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
  const composed = [text(payload.family_name), text(payload.given_name)].filter(Boolean).join(' ');
  return {
    subject: payload.sub.toLowerCase(),
    email: text(payload.email),
    emailVerified: payload.email_verified === true,
    fullName: composed || text(payload.name) || text(payload.preferred_username),
    sid: typeof payload.sid === 'string' ? payload.sid : null,
  };
}

// ── Authorization and token endpoints ──

export interface Pkce {
  verifier: string;
  challenge: string;
}

export function newPkce(): Pkce {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

export function authorizationUrl(
  d: Discovery,
  p: { state: string; nonce: string; challenge: string },
): string {
  const url = new URL(d.authorizationEndpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', config.sso.oidc.clientId);
  url.searchParams.set('redirect_uri', config.sso.oidc.redirectUri);
  url.searchParams.set('scope', config.sso.oidc.scopes);
  url.searchParams.set('state', p.state);
  url.searchParams.set('nonce', p.nonce);
  url.searchParams.set('code_challenge', p.challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

export interface TokenSet {
  accessToken: string;
  idToken: string | null;
  refreshToken: string | null;
}

async function tokenRequest(params: Record<string, string>): Promise<TokenSet> {
  const d = discovery ?? (await ensureDiscovery());
  if (!d) throw new KcError('unreachable', 'discovery not reached');
  // RFC 6749 §2.3.1: the id and the secret are form-encoded before they are joined for Basic.
  const basic = Buffer.from(
    `${encodeURIComponent(config.sso.oidc.clientId)}:${encodeURIComponent(config.sso.oidc.clientSecret)}`,
  ).toString('base64');
  const res = await kcFetch(d.tokenEndpoint, {
    method: 'POST',
    headers: {
      authorization: `Basic ${basic}`,
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    },
    body: new URLSearchParams(params).toString(),
  });
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (res.status === 200 && typeof body?.access_token === 'string') {
    return {
      accessToken: body.access_token,
      idToken: typeof body.id_token === 'string' ? body.id_token : null,
      refreshToken: typeof body.refresh_token === 'string' ? body.refresh_token : null,
    };
  }
  if (body?.error === 'invalid_grant') throw new KcError('invalid_grant', `HTTP ${res.status}`);
  throw new KcError(
    'rejected',
    `token endpoint HTTP ${res.status}${typeof body?.error === 'string' ? ` ${body.error}` : ''}`,
  );
}

export function exchangeCode(code: string, verifier: string): Promise<TokenSet> {
  return tokenRequest({
    grant_type: 'authorization_code',
    code,
    redirect_uri: config.sso.oidc.redirectUri,
    code_verifier: verifier,
  });
}

export function refreshGrant(refreshToken: string): Promise<TokenSet> {
  return tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken });
}

/**
 * Keycloak's logout URL with the hint that spares the person its «Do you want to log out?» page.
 * Built even when discovery has not been reached (a logout must work in an outage): Keycloak's
 * standard path is the fallback.
 */
export function endSessionUrl(idToken: string | null): string {
  const base = discovery?.endSessionEndpoint ?? `${ISSUER()}/protocol/openid-connect/logout`;
  const url = new URL(base);
  if (idToken) url.searchParams.set('id_token_hint', idToken);
  url.searchParams.set('client_id', config.sso.oidc.clientId);
  url.searchParams.set('post_logout_redirect_uri', config.sso.oidc.postLogoutRedirectUri);
  return url.toString();
}

/** The `iss` parameter of an authorization response (RFC 9207), judged against discovery. */
export function issParameterAcceptable(iss: string | undefined): boolean {
  if (iss === undefined) return !discovery?.issParameterSupported;
  return normalizeIssuer(iss) === ISSUER();
}

/** Readiness' informational word; never changes a status code (plan A8). */
export function ssoReadiness(): 'ok' | 'unavailable' | null {
  if (!config.sso.oidc.configured) return null;
  return discovery && !breakerOpen() ? 'ok' : 'unavailable';
}

/** Tests start every scenario from a process that has never spoken to Keycloak. */
export function resetOidcStateForTests(): void {
  discovery = null;
  discoveryAttemptAt = 0;
  discoveryInFlight = null;
  jwks = null;
  jwksFetchedAt = 0;
  consecutiveFailures = 0;
  breakerOpenUntil = 0;
}
