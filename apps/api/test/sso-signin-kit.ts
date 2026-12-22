import { createHash, randomUUID } from 'node:crypto';
import { exportJWK, generateKeyPair, SignJWT, type JWK, type KeyLike } from 'jose';
import { vi } from 'vitest';

/**
 * A stand-in for the realm the su10 sign-in talks to (ADR 0266, stage 3): discovery, the key set,
 * the authorization step (a test plays the browser) and the token endpoint with the code and
 * refresh grants. Outbound HTTP is `vi.stubGlobal('fetch', …)`, like the stage 2 kit; a request the
 * stand-in does not know fails the test instead of reaching a network.
 *
 * What makes it useful for the properties under test is that every claim a token carries can be
 * bent per scenario — the audience, `azp`, issuer, lifetime, signing key, `sub` — and that the
 * refresh grant has a mode (`ok`, `invalid_grant`, `down`, `http500`, `hang`) and counts its calls.
 *
 * Nothing here is a real address or a real secret: the repository is public.
 */

export interface RealmUser {
  sub: string;
  email: string;
  /**
   * The `email_verified` claim of both tokens. The portal does not read it (ADR 0266 decision 5); the
   * default `false` is what su10 sends, having no SMTP to confirm an address with.
   */
  emailVerified: boolean;
  givenName: string;
  familyName: string;
  /** Client roles in `resource_access.<client>.roles`; `null` omits `resource_access` altogether. */
  roles: string[] | null;
}

export type RefreshMode = 'ok' | 'invalid_grant' | 'down' | 'http500' | 'hang' | 'invalid_client';

export interface TokenBending {
  aud?: string | string[];
  azp?: string;
  iss?: string;
  /** Seconds from now; negative makes an expired token. */
  expiresIn?: number;
  /** Sign with a key the realm does not publish. */
  foreignKey?: boolean;
  /** Sign with a published key's id but another key (a forged signature). */
  sub?: string;
  /** The nonce the id_token carries instead of the login's. */
  nonce?: string;
  /** Leave claims out of the token (a token this realm would not sign). */
  omit?: Array<'iat' | 'exp'>;
}

interface PendingCode {
  user: RealmUser;
  nonce: string;
  challenge: string;
  bendingAccess: TokenBending;
  bendingId: TokenBending;
  omitRefreshToken: boolean;
}

export interface SignInStand {
  issuer: string;
  clientId: string;
  redirectUri: string;
  calls: { discovery: number; jwks: number; code: number; refresh: number; other: string[] };
  refreshMode: RefreshMode;
  /** Milliseconds the refresh grant answers after (a slow Keycloak). */
  refreshDelayMs: number;
  /** Bends the next `authorization_code` answer's access token / id_token. */
  nextCode: { access: TokenBending; id: TokenBending; omitRefreshToken: boolean };
  /** Bends the next refresh answers' access token. */
  refreshBending: TokenBending;
  /** The user the refresh grant answers for; changing `roles` there changes the next answer. */
  userOf: Map<string, RealmUser>;
  /** Makes the stand answer 503 to discovery until switched back. */
  discoveryDown: boolean;
  /** Publishes a new key set (a rotation); `keepOld` keeps the previous key in the set too. */
  rotateKeys: (keepOld: boolean) => Promise<void>;
  /** The browser's side: what Keycloak redirects back with, for the state in `authorizationUrl`. */
  authorize: (authorizationUrl: string, user: RealmUser) => string;
  resetCalls: () => void;
}

export function realmUser(overrides: Partial<RealmUser> = {}): RealmUser {
  const sub = overrides.sub ?? randomUUID();
  return {
    sub,
    email: `su10-${sub.slice(0, 8)}@example.test`,
    emailVerified: false,
    givenName: 'Иван',
    familyName: 'Тестов',
    roles: ['access'],
    ...overrides,
  };
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

interface Key {
  kid: string;
  privateKey: KeyLike;
  jwk: JWK;
}

async function newKey(): Promise<Key> {
  const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
  const kid = `kid-${randomUUID().slice(0, 8)}`;
  return {
    kid,
    privateKey,
    jwk: { ...(await exportJWK(publicKey)), kid, alg: 'RS256', use: 'sig' },
  };
}

export async function installSignInStand(env: Record<string, string>): Promise<SignInStand> {
  const issuer = env.OIDC_ISSUER!.replace(/\/$/, '');
  const clientId = env.OIDC_CLIENT_ID!;
  const secret = env.OIDC_CLIENT_SECRET!;
  const redirectUri = env.OIDC_REDIRECT_URI!;
  const tokenEndpoint = `${issuer}/protocol/openid-connect/token`;
  const jwksUri = `${issuer}/protocol/openid-connect/certs`;
  const published: Key[] = [await newKey()];
  const foreign = await newKey();
  const codes = new Map<string, PendingCode>();
  const refreshTokens = new Map<string, string>();
  let issued = 0;

  const stand: SignInStand = {
    issuer,
    clientId,
    redirectUri,
    calls: { discovery: 0, jwks: 0, code: 0, refresh: 0, other: [] },
    refreshMode: 'ok',
    refreshDelayMs: 0,
    nextCode: { access: {}, id: {}, omitRefreshToken: false },
    refreshBending: {},
    userOf: new Map(),
    discoveryDown: false,
    rotateKeys: async (keepOld) => {
      const fresh = await newKey();
      published.splice(0, published.length, ...(keepOld ? [...published, fresh] : [fresh]));
    },
    authorize: (authorizationUrl, user) => {
      const url = new URL(authorizationUrl);
      const code = `code-${randomUUID()}`;
      codes.set(code, {
        user,
        nonce: url.searchParams.get('nonce')!,
        challenge: url.searchParams.get('code_challenge')!,
        bendingAccess: stand.nextCode.access,
        bendingId: stand.nextCode.id,
        omitRefreshToken: stand.nextCode.omitRefreshToken,
      });
      stand.nextCode = { access: {}, id: {}, omitRefreshToken: false };
      return code;
    },
    resetCalls: () => {
      stand.calls = { discovery: 0, jwks: 0, code: 0, refresh: 0, other: [] };
    },
  };

  async function sign(
    claims: Record<string, unknown>,
    bending: TokenBending,
    defaults: { aud: string | string[]; azp?: string },
  ): Promise<string> {
    const key = bending.foreignKey ? { ...foreign, kid: published[0]!.kid } : published.at(-1)!;
    const jwt = new SignJWT({
      ...claims,
      ...(bending.azp !== undefined || defaults.azp ? { azp: bending.azp ?? defaults.azp } : {}),
      ...(bending.nonce !== undefined ? { nonce: bending.nonce } : {}),
    })
      .setProtectedHeader({ alg: 'RS256', kid: key.kid })
      .setIssuer(bending.iss ?? issuer)
      .setAudience(bending.aud ?? defaults.aud)
      .setSubject(bending.sub ?? String(claims.sub));
    if (!bending.omit?.includes('iat')) jwt.setIssuedAt();
    if (!bending.omit?.includes('exp')) {
      jwt.setExpirationTime(Math.floor(Date.now() / 1000) + (bending.expiresIn ?? 300));
    }
    return jwt.sign(key.privateKey);
  }

  const accessToken = (user: RealmUser, bending: TokenBending) =>
    sign(
      {
        sub: user.sub,
        email: user.email,
        email_verified: user.emailVerified,
        preferred_username: user.email,
        sid: `sid-${user.sub.slice(0, 8)}`,
        ...(user.roles ? { resource_access: { [clientId]: { roles: user.roles } } } : {}),
      },
      bending,
      // What Keycloak's audience resolve does: the client joins `aud` only for a user who holds one of
      // its roles, so a person without the access role gets a token whose `aud` lacks the portal.
      {
        aud: user.roles && user.roles.length > 0 ? ['account', clientId] : ['account'],
        azp: clientId,
      },
    );
  const idToken = (user: RealmUser, nonce: string | null, bending: TokenBending) =>
    sign(
      {
        sub: user.sub,
        email: user.email,
        email_verified: user.emailVerified,
        given_name: user.givenName,
        family_name: user.familyName,
        name: `${user.givenName} ${user.familyName}`,
        sid: `sid-${user.sub.slice(0, 8)}`,
        ...(nonce !== null ? { nonce } : {}),
      },
      bending,
      { aud: clientId, azp: clientId },
    );

  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const href = url.toString();

    if (href === `${issuer}/.well-known/openid-configuration`) {
      stand.calls.discovery += 1;
      if (stand.discoveryDown) return json({ error: 'unavailable' }, 503);
      return json({
        issuer,
        authorization_endpoint: `${issuer}/protocol/openid-connect/auth`,
        token_endpoint: tokenEndpoint,
        jwks_uri: jwksUri,
        end_session_endpoint: `${issuer}/protocol/openid-connect/logout`,
        authorization_response_iss_parameter_supported: true,
      });
    }
    if (href === jwksUri) {
      stand.calls.jwks += 1;
      return json({ keys: published.map((k) => k.jwk) });
    }
    if (href === tokenEndpoint) {
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      const expected = Buffer.from(
        `${encodeURIComponent(clientId)}:${encodeURIComponent(secret)}`,
      ).toString('base64');
      const form = new URLSearchParams(String(init?.body ?? ''));
      if (auth !== `Basic ${expected}`) return json({ error: 'invalid_client' }, 401);

      if (form.get('grant_type') === 'authorization_code') {
        stand.calls.code += 1;
        const pending = codes.get(form.get('code') ?? '');
        codes.delete(form.get('code') ?? '');
        const verifier = form.get('code_verifier') ?? '';
        const challenge = createHash('sha256').update(verifier).digest('base64url');
        if (
          !pending ||
          form.get('redirect_uri') !== redirectUri ||
          challenge !== pending.challenge
        ) {
          return json({ error: 'invalid_grant' }, 400);
        }
        issued += 1;
        const refresh = `refresh-${issued}-${randomUUID()}`;
        refreshTokens.set(refresh, pending.user.sub);
        stand.userOf.set(pending.user.sub, pending.user);
        return json({
          access_token: await accessToken(pending.user, pending.bendingAccess),
          id_token: await idToken(pending.user, pending.nonce, pending.bendingId),
          ...(pending.omitRefreshToken ? {} : { refresh_token: refresh }),
          token_type: 'Bearer',
        });
      }

      if (form.get('grant_type') === 'refresh_token') {
        stand.calls.refresh += 1;
        if (stand.refreshDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, stand.refreshDelayMs));
        }
        switch (stand.refreshMode) {
          case 'down':
            throw new TypeError('fetch failed');
          case 'hang':
            // Never answers; the client's 5 s timeout aborts it.
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () =>
                reject(new DOMException('aborted', 'TimeoutError')),
              );
            });
          case 'http500':
            return json({ error: 'server_error' }, 500);
          case 'invalid_grant':
            return json({ error: 'invalid_grant', error_description: 'Session not active' }, 400);
          case 'invalid_client':
            return json({ error: 'invalid_client' }, 401);
          case 'ok': {
            const sub = refreshTokens.get(form.get('refresh_token') ?? '');
            const user = sub ? stand.userOf.get(sub) : undefined;
            if (!user) return json({ error: 'invalid_grant' }, 400);
            return json({
              access_token: await accessToken(user, stand.refreshBending),
              id_token: await idToken(user, null, {}),
              refresh_token: form.get('refresh_token'),
              token_type: 'Bearer',
            });
          }
        }
      }
    }
    stand.calls.other.push(`${init?.method ?? 'GET'} ${href}`);
    throw new Error(`the realm stand-in does not know ${init?.method ?? 'GET'} ${href}`);
  });
  return stand;
}
