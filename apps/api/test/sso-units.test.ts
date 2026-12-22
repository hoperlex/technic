import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { SSO_LOGIN_ERRORS } from '@technic/contracts';

/**
 * The pieces of the su10 sign-in that need no database and no Keycloak (ADR 0266, stage 3): the
 * encryption of what the portal keeps (state cookies, stored tokens), the `returnUrl` filter, the
 * wall around the service routes, and the vocabulary the portal and the server share.
 */

const KEY = Buffer.alloc(32, 5).toString('base64');

// `/metrics` reads the database; what is under test is the wall in front of it.
vi.mock('../src/services/metrics', () => ({
  collectMetrics: async () => '# HELP technic_up 1\ntechnic_up 1\n',
}));

beforeAll(() => {
  const { publicKey } = generateKeyPairSync('ed25519');
  Object.assign(process.env, {
    NODE_ENV: 'test',
    PUBLIC_ORIGIN: 'https://portal.test',
    DATABASE_URL: 'postgres://user:pass@localhost:5432/technic_test',
    JWT_PUBLIC_KEY_PEM: String(publicKey.export({ type: 'spki', format: 'pem' })),
    COOKIE_SECRET: 'test-cookie-secret-value',
    CSRF_SECRET: 'test-csrf-secret-value',
    S3_ENDPOINT: 'https://s3.test.local',
    S3_BUCKET: 'test-bucket',
    S3_ACCESS_KEY_ID: 'test-key',
    S3_SECRET_ACCESS_KEY: 'test-secret',
    LOG_LEVEL: 'fatal',
    OIDC_ISSUER: 'https://sso.example.invalid/realms/units',
    OIDC_CLIENT_ID: 'portal',
    OIDC_CLIENT_SECRET: 'unit-secret',
    OIDC_REDIRECT_URI: 'https://portal.test/api/auth/oidc/callback',
    OIDC_POST_LOGOUT_REDIRECT_URI: 'https://portal.test/login',
    SSO_ENCRYPTION_KEY: KEY,
  });
});

afterAll(() => {
  for (const name of [
    'OIDC_ISSUER',
    'OIDC_CLIENT_ID',
    'OIDC_CLIENT_SECRET',
    'OIDC_REDIRECT_URI',
    'OIDC_POST_LOGOUT_REDIRECT_URI',
    'SSO_ENCRYPTION_KEY',
    'TRUST_PROXY',
  ]) {
    delete process.env[name];
  }
});

describe('encryption of what the portal keeps', () => {
  it('round-trips, and a value opens only with the AAD it was sealed with', async () => {
    const { encryptSso, decryptSso } = await import('../src/services/sso/crypto');

    const sealed = encryptSso('refresh-token-value', 'session-1');

    expect(sealed.startsWith('v1.')).toBe(true);
    expect(sealed).not.toContain('refresh-token-value');
    expect(decryptSso(sealed, 'session-1')).toBe('refresh-token-value');
    // Moved to another row: the tag check fails, nothing opens.
    expect(decryptSso(sealed, 'session-2')).toBeNull();
  });

  it('a fresh IV makes two seals of one value differ, and tampering or garbage opens nothing', async () => {
    const { encryptSso, decryptSso } = await import('../src/services/sso/crypto');

    const a = encryptSso('same', 'aad');
    const b = encryptSso('same', 'aad');
    const flipped = `${a.slice(0, -2)}${a.endsWith('AA') ? 'BB' : 'AA'}`;

    expect(a).not.toBe(b);
    expect(decryptSso(flipped, 'aad')).toBeNull();
    for (const junk of ['', 'v1.', 'v1.AAAA', 'v2.abc', 'plain text', `v1.${'A'.repeat(200)}`]) {
      expect(decryptSso(junk, 'aad')).toBeNull();
    }
  });
});

describe('returnUrl', () => {
  it.each([
    ['/', '/'],
    ['/service-requests?tab=open#top', '/service-requests?tab=open#top'],
    ['/a/b/c', '/a/b/c'],
    ['https://evil.example/x', '/'],
    ['http://evil.example', '/'],
    ['//evil.example/x', '/'],
    ['/\\evil.example', '/'],
    ['/a\\b', '/'],
    ['relative', '/'],
    ['', '/'],
    ['/ok\r\nLocation: x', '/'],
    ['/ok\u0000', '/'],
    ['javascript:alert(1)', '/'],
  ])('%j becomes %j', async (input, expected) => {
    const { safeReturnUrl } = await import('../src/services/sso/return-url');

    expect(safeReturnUrl(input)).toBe(expected);
  });

  it('refuses a non-string and anything over 512 characters, accepts exactly 512', async () => {
    const { safeReturnUrl } = await import('../src/services/sso/return-url');

    expect(safeReturnUrl(undefined)).toBe('/');
    expect(safeReturnUrl(['/a'])).toBe('/');
    expect(safeReturnUrl(`/${'a'.repeat(511)}`)).toHaveLength(512);
    expect(safeReturnUrl(`/${'a'.repeat(512)}`)).toBe('/');
  });
});

describe('the state cookies of sign-ins in flight', () => {
  /** A browser jar fed by the fake reply: what a person who clicked «Войти» again and again holds. */
  async function jarAfterLogins(count: number, returnUrl: string) {
    const { newStateValue, startLoginState } = await import('../src/services/sso/login-state');
    const jar = new Map<string, string>();
    for (let i = 0; i < count; i += 1) {
      const reply = {
        setCookie: (name: string, value: string) => void jar.set(name, value),
        clearCookie: (name: string) => void jar.delete(name),
      };
      startLoginState({ cookies: Object.fromEntries(jar) } as never, reply as never, {
        state: newStateValue(),
        nonce: newStateValue(),
        verifier: newStateValue(),
        returnUrl,
        createdAt: Date.now() + i,
      });
    }
    return jar;
  }
  const weight = (jar: Map<string, string>) =>
    [...jar].reduce((sum, [name, value]) => sum + name.length + value.length, 0);

  it('never holds more than five, newest kept, and together they stay under the header budget', async () => {
    const { MAX_STATE_COOKIES, MAX_STATE_COOKIES_BYTES } =
      await import('../src/services/sso/login-state');

    const jar = await jarAfterLogins(12, `/${'x'.repeat(511)}`);

    expect(jar.size).toBeLessThanOrEqual(MAX_STATE_COOKIES);
    expect(weight(jar)).toBeLessThanOrEqual(MAX_STATE_COOKIES_BYTES);
    // With a returnUrl at its cap a cookie is about a kilobyte: the byte budget, not the count,
    // is what limits, and it still leaves several tabs their sign-in.
    expect(jar.size).toBeGreaterThanOrEqual(3);
  });

  it('a short returnUrl keeps all five', async () => {
    const jar = await jarAfterLogins(8, '/');

    expect(jar.size).toBe(5);
  });
});

describe('the wall around /metrics, /health/* and /internal/*', () => {
  it('names the networks a TRUST_PROXY value carries, and none for a hop count', async () => {
    const { internalNetworksOf, isInternalPeer } = await import('../src/lib/internal-network');

    expect(internalNetworksOf(1)).toBeNull();
    expect(internalNetworksOf(true)).toBeNull();
    expect(internalNetworksOf('loopback')).toBeNull();
    const networks = internalNetworksOf('10.77.0.0/24')!;
    expect(isInternalPeer('10.77.0.9', networks)).toBe(true);
    expect(isInternalPeer('::ffff:10.77.0.9', networks)).toBe(true);
    expect(isInternalPeer('10.77.1.9', networks)).toBe(false);
    expect(isInternalPeer('172.18.0.4', networks)).toBe(false);
    // Loopback always: the container healthchecks run there.
    expect(isInternalPeer('127.0.0.1', networks)).toBe(true);
    expect(isInternalPeer('::1', networks)).toBe(true);
    expect(isInternalPeer(undefined, networks)).toBe(false);
    expect(isInternalPeer('not an address', networks)).toBe(false);
    expect(internalNetworksOf(['10.77.0.0/24', '192.168.5.0/28'])).toHaveLength(2);
    expect(isInternalPeer('192.168.5.20', internalNetworksOf('192.168.5.0/28')!)).toBe(false);
    expect(isInternalPeer('192.168.5.14', internalNetworksOf('192.168.5.0/28')!)).toBe(true);
  });

  it('refuses a peer outside the subnet on the service paths and nowhere else', async () => {
    process.env.TRUST_PROXY = '10.77.0.0/24';
    // The login entry asks for discovery; the address does not exist, and the answer is «unreachable».
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('fetch failed');
    });
    const { buildApp } = await import('../src/app');
    const app = await buildApp();
    const from = (remoteAddress: string, url: string) =>
      app.inject({ method: 'GET', url, remoteAddress });

    // A container on the shared `edge` network, calling the API directly.
    for (const path of ['/metrics', '/health/ready', '/health/live', '/internal/mail/runs']) {
      expect((await from('172.18.0.9', path)).statusCode, path).toBe(403);
    }
    // The portal's own network and loopback pass the wall (what they get past it is another matter).
    expect((await from('10.77.0.5', '/health/live')).statusCode).toBe(200);
    expect((await from('127.0.0.1', '/health/live')).statusCode).toBe(200);
    expect((await from('10.77.0.5', '/metrics')).statusCode).toBe(200);
    expect((await from('10.77.0.5', '/internal/mail/runs')).statusCode).not.toBe(403);
    // The router decodes the path, so the wall must read it the same way: these are `/metrics`,
    // `/health/ready` and `/internal/mail/runs` spelled with escapes, and each reaches its route.
    for (const path of [
      '/%6Detrics',
      '/%68ealth/ready',
      '/%69nternal/mail/runs',
      '/health/%72eady',
    ]) {
      expect((await from('172.18.0.9', path)).statusCode, path).toBe(403);
    }
    expect((await from('10.77.0.5', '/%6Detrics')).statusCode).toBe(200);
    // Browser routes are not behind it: nginx forwards them from inside, and a direct caller on `edge`
    // is judged by the session guard like anybody.
    expect((await from('172.18.0.9', '/api/v1/auth/captcha')).statusCode).toBe(200);
    expect((await from('172.18.0.9', '/api/auth/oidc/login')).statusCode).toBe(302);
    vi.unstubAllGlobals();
    await app.close();
  }, 30_000);

  it('is off when TRUST_PROXY is a hop count, as in development and the stand', async () => {
    process.env.TRUST_PROXY = '1';
    const { buildApp } = await import('../src/app');
    const app = await buildApp();

    const res = await app.inject({
      method: 'GET',
      url: '/health/live',
      remoteAddress: '172.18.0.9',
    });

    expect(res.statusCode).toBe(200);
    await app.close();
  }, 30_000);
});

describe('logout without a session', () => {
  it('with su10 configured it still names the address to leave su10 by, without an id_token_hint', async () => {
    const { buildApp } = await import('../src/app');
    const { config } = await import('../src/config');
    const app = await buildApp();
    const logout = () =>
      app.inject({ method: 'POST', url: '/api/v1/auth/logout', remoteAddress: '203.0.113.9' });

    // «Выйти» on /no-access and /access-requested: no portal session exists, the su10 one does.
    const res = await logout();
    const body = res.json<{ ok: boolean; endSessionUrl?: string }>();
    expect(res.statusCode).toBe(200);
    expect(body.ok).toBe(true);
    const url = new URL(body.endSessionUrl!);
    expect(url.pathname).toBe('/realms/units/protocol/openid-connect/logout');
    expect(url.searchParams.get('client_id')).toBe('portal');
    expect(url.searchParams.get('post_logout_redirect_uri')).toBe('https://portal.test/login');
    expect(url.searchParams.has('id_token_hint')).toBe(false);

    // Without su10 there is nothing to leave.
    const configured = config.sso.oidc.configured;
    config.sso.oidc.configured = false;
    try {
      expect((await logout()).json()).toEqual({ ok: true });
    } finally {
      config.sso.oidc.configured = configured;
    }
    await app.close();
  }, 30_000);
});

describe('the rate limit of the sign-in entry', () => {
  it('past the limit a navigation is redirected to the form with a message, never shown a JSON error', async () => {
    delete process.env.TRUST_PROXY;
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('fetch failed');
    });
    const { buildApp } = await import('../src/app');
    const app = await buildApp();
    const hit = () =>
      app.inject({
        method: 'GET',
        url: '/api/auth/oidc/login?returnUrl=/x',
        remoteAddress: '203.0.113.7',
      });

    const answers = [];
    for (let i = 0; i < 125; i += 1) answers.push(await hit());

    // A hundred and twenty a minute are served (here, as «unavailable»: the realm is unreachable),
    // and the rest are not a 429 either: the same redirect, now with the limiter's Retry-After.
    expect(answers.every((res) => res.statusCode === 302)).toBe(true);
    expect(answers.every((res) => res.headers.location === '/login?sso_error=unavailable')).toBe(
      true,
    );
    expect(answers[119]!.headers['retry-after']).toBeUndefined();
    expect(answers[124]!.headers['retry-after']).toBeDefined();
    expect(answers[124]!.headers['cache-control']).toBe('no-store');
    vi.unstubAllGlobals();
    await app.close();
  }, 60_000);
});

describe('the shared vocabulary', () => {
  it('lists every sso_error the login page can be sent with', () => {
    expect([...SSO_LOGIN_ERRORS].sort()).toEqual(
      ['access_denied', 'driver_closed', 'failed', 'maintenance', 'state', 'unavailable'].sort(),
    );
  });
});
