import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';

/**
 * What the su10 db tests share (ADR 0266, stage 2): the environment of a portal with the group
 * sync configured, and a stand-in for the two Keycloak endpoints the sync talks to — the discovery
 * and token endpoint, and the Admin API of one group.
 *
 * Outbound HTTP is replaced by `vi.stubGlobal('fetch', …)`, the way `smart-captcha.test.ts` does it,
 * so the real client code (`kc-admin.ts`) runs against a server that answers from test state. A
 * request the stand-in does not know fails the test loudly instead of reaching the network.
 *
 * Nothing here is a real address or a real secret: the repository is public.
 */

export interface KcMemberStub {
  id: string;
  username?: string;
  email?: string | null;
  firstName?: string;
  lastName?: string;
  enabled?: boolean;
  /**
   * Sent by the Admin API and ignored by the portal (ADR 0266 decision 5). The member helper defaults
   * it to `false`, as su10 has it: without SMTP nobody's address is ever marked verified.
   */
  emailVerified?: boolean;
}

export interface KeycloakStub {
  issuer: string;
  adminApi: string;
  group: string;
  /** The members the Admin API lists, in order; the stand-in pages them by `first` and `max`. */
  members: KcMemberStub[];
  /**
   * When set, the Nth complete read of the group (counted by group searches since `resetCalls`)
   * lists `readSequence[N]` instead of `members`; reads past its end list `members`. For a group
   * that changes while it is being read.
   */
  readSequence: KcMemberStub[][] | null;
  /** The `issuer` the discovery document claims; `null` — the configured one. */
  discoveryIssuer: string | null;
  /** `false` — the group search finds nothing. */
  groupExists: boolean;
  /** A status the Admin API answers every call with instead of data (403, 500…); `null` — normal. */
  adminStatus: number | null;
  /** How many calls of each kind came in since the last `resetCalls`. */
  calls: { discovery: number; token: number; groupSearch: number; members: number };
  /** The `max` and `first` of every members page asked for, in order. */
  pages: Array<{ first: number; max: number }>;
  resetCalls: () => void;
}

/** A unique group-id-free environment: every file gets its own issuer, so parallel files never share rows. */
export function ssoEnvironment(run: string): Record<string, string> {
  return {
    OIDC_ISSUER: `https://sso.example.invalid/realms/test-${run}`,
    KC_ADMIN_API: `https://sso.example.invalid/admin/realms/test-${run}`,
    KC_ADMIN_CLIENT_ID: 'sync-client',
    KC_ADMIN_CLIENT_SECRET: `sync-secret-${run}`,
    KC_ACCESS_GROUP: 'access-group',
  };
}

/** The sign-in half of the su10 variables, for the tests of the letter that needs it. */
export function ssoSignInEnvironment(run: string): Record<string, string> {
  return {
    OIDC_CLIENT_ID: 'portal',
    OIDC_CLIENT_SECRET: `client-secret-${run}`,
    OIDC_REDIRECT_URI: 'http://localhost:5173/api/auth/oidc/callback',
    OIDC_POST_LOGOUT_REDIRECT_URI: 'http://localhost:5173/login',
    SSO_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  };
}

/** The ordinary environment of a db test of the API, with mail on and its transport a log. */
export function prepareApiEnv(databaseUrl: string): void {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  process.env.DATABASE_URL = databaseUrl;
  process.env.PUBLIC_ORIGIN ??= 'http://localhost:5173';
  process.env.COOKIE_SECRET ??= 'test-cookie-secret-0123456789abcdef';
  process.env.CSRF_SECRET ??= 'test-csrf-secret-0123456789abcdef';
  process.env.JWT_PRIVATE_KEY_PEM = String(privateKey.export({ type: 'pkcs8', format: 'pem' }));
  process.env.JWT_PUBLIC_KEY_PEM = String(publicKey.export({ type: 'spki', format: 'pem' }));
  process.env.S3_ENDPOINT ??= 'http://localhost:9000';
  process.env.S3_BUCKET ??= 'test';
  process.env.S3_ACCESS_KEY_ID ??= 'test';
  process.env.S3_SECRET_ACCESS_KEY ??= 'test-secret';
  process.env.LOG_LEVEL ??= 'error';
  process.env.MAIL_ENABLED = 'true';
  process.env.MAIL_TRANSPORT = 'log';
}

/** A fresh member with a unique `sub` and e-mail; the fields can be overridden. */
export function member(overrides: Partial<KcMemberStub> = {}): KcMemberStub {
  const id = overrides.id ?? randomUUID();
  return {
    id,
    username: `user-${id.slice(0, 6)}`,
    email: `kc-${id.slice(0, 8)}@example.test`,
    firstName: 'Иван',
    lastName: `Тестов-${id.slice(0, 4)}`,
    enabled: true,
    emailVerified: false,
    ...overrides,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Replaces `fetch` with the Keycloak stand-in; undo with `vi.unstubAllGlobals()`. */
export function installKeycloakStub(env: Record<string, string>): KeycloakStub {
  const issuer = env.OIDC_ISSUER!;
  const adminApi = env.KC_ADMIN_API!;
  const tokenEndpoint = `${issuer}/protocol/openid-connect/token`;
  const groupId = 'group-id-1';
  const stub: KeycloakStub = {
    issuer,
    adminApi,
    group: env.KC_ACCESS_GROUP!,
    members: [],
    readSequence: null,
    discoveryIssuer: null,
    groupExists: true,
    adminStatus: null,
    calls: { discovery: 0, token: 0, groupSearch: 0, members: 0 },
    pages: [],
    resetCalls: () => {
      stub.calls = { discovery: 0, token: 0, groupSearch: 0, members: 0 };
      stub.pages = [];
    },
  };

  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const href = url.toString();

    if (href === `${issuer}/.well-known/openid-configuration`) {
      stub.calls.discovery += 1;
      return json({ issuer: stub.discoveryIssuer ?? issuer, token_endpoint: tokenEndpoint });
    }
    if (href === tokenEndpoint) {
      stub.calls.token += 1;
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      const expected = Buffer.from(
        `${encodeURIComponent(env.KC_ADMIN_CLIENT_ID!)}:${encodeURIComponent(env.KC_ADMIN_CLIENT_SECRET!)}`,
      ).toString('base64');
      if (auth !== `Basic ${expected}` || init?.body !== 'grant_type=client_credentials') {
        return json({ error: 'invalid_client' }, 401);
      }
      return json({ access_token: `access-token-${stub.calls.token}`, expires_in: 300 });
    }
    if (href.startsWith(`${adminApi}/`)) {
      const bearer = new Headers(init?.headers).get('authorization') ?? '';
      if (!bearer.startsWith('Bearer access-token-')) return json({}, 401);
      if (stub.adminStatus !== null) return json({ error: 'stubbed' }, stub.adminStatus);
      if (url.pathname.endsWith('/groups')) {
        stub.calls.groupSearch += 1;
        expect(url.searchParams.get('exact')).toBe('true');
        const search = url.searchParams.get('search');
        // The search may also return partial matches: the client must pick the exact name.
        return json(
          stub.groupExists
            ? [
                { id: 'other-id', name: `${search}-archive` },
                { id: groupId, name: search },
              ]
            : [{ id: 'other-id', name: `${search}-archive` }],
        );
      }
      if (url.pathname.endsWith(`/groups/${groupId}/members`)) {
        stub.calls.members += 1;
        const first = Number(url.searchParams.get('first'));
        const max = Number(url.searchParams.get('max'));
        stub.pages.push({ first, max });
        const read = stub.readSequence?.[stub.calls.groupSearch - 1] ?? stub.members;
        return json(read.slice(first, first + max));
      }
    }
    throw new Error(`the Keycloak stand-in does not know ${init?.method ?? 'GET'} ${href}`);
  });
  return stub;
}
