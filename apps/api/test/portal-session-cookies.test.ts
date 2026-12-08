import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyReply, FastifyRequest } from 'fastify';

/**
 * The cookie helpers and the row-less checks of the portal cookie session (ADR 0261): names,
 * attributes, the CSRF value and the three refusals. No database: every function here is a pure
 * function of the request and the configuration.
 *
 * `assertCookieOrigin` has its own file (`cookie-origin.test.ts`).
 */

const SECRET = 'unit-test-csrf-secret-0123456789';
const cfg = {
  isProd: false,
  publicOrigin: 'https://auto.su10.ru',
  auth: { csrfSecret: SECRET },
};
vi.mock('../src/config', () => ({ config: cfg }));

const {
  assertCsrfToken,
  assertExpectedUser,
  assertSameSiteFetch,
  clearPortalSessionCookies,
  csrfTokenFor,
  isUnsafeMethod,
  readPortalSessionCookie,
  setPortalSessionCookies,
  setRefreshCookie,
} = await import('../src/lib/cookies');

interface Call {
  name: string;
  value: string;
  opts: Record<string, unknown>;
}

function fakeReply() {
  const set: Call[] = [];
  const cleared: Call[] = [];
  const reply = {
    setCookie: (name: string, value: string, opts: Record<string, unknown>) => {
      set.push({ name, value, opts });
      return reply;
    },
    clearCookie: (name: string, opts: Record<string, unknown>) => {
      cleared.push({ name, value: '', opts });
      return reply;
    },
  };
  return { reply: reply as unknown as FastifyReply, set, cleared };
}

function fakeRequest(options: {
  headers?: Record<string, string>;
  cookies?: Record<string, string> | null;
  method?: string;
}) {
  const warn = vi.fn();
  const info = vi.fn();
  const req = {
    headers: options.headers ?? {},
    cookies: options.cookies === undefined ? {} : options.cookies,
    method: options.method ?? 'GET',
    log: { warn, info },
  };
  return { req: req as unknown as FastifyRequest, warn, info };
}

beforeEach(() => {
  cfg.isProd = false;
});

describe('csrfTokenFor', () => {
  it('is the HMAC of the session id under CSRF_SECRET, in base64url', () => {
    // Computed independently of the implementation: a value taken from the code under test would
    // agree with it whatever it did.
    const expected = createHmac('sha256', SECRET).update('session-1').digest('base64url');
    expect(csrfTokenFor('session-1')).toBe(expected);
  });

  it('differs per session and per secret', () => {
    expect(csrfTokenFor('a')).not.toBe(csrfTokenFor('b'));
    const before = csrfTokenFor('a');
    cfg.auth.csrfSecret = 'another-secret-0123456789abcdef';
    try {
      expect(csrfTokenFor('a')).not.toBe(before);
    } finally {
      cfg.auth.csrfSecret = SECRET;
    }
  });
});

describe('setPortalSessionCookies', () => {
  const expiresAt = new Date('2026-12-21T10:00:00.000Z');
  /** Exactly the 14-day idle window before the deadline above, so Max-Age is a round number. */
  const FOURTEEN_DAYS_S = 14 * 24 * 60 * 60;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T10:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sets an httpOnly session cookie and a script-readable CSRF cookie, bare names outside production', () => {
    const { reply, set } = fakeReply();
    setPortalSessionCookies(reply, { id: 'sid', token: 'tok', idleExpiresAt: expiresAt });
    expect(set).toEqual([
      {
        name: 'technic_session',
        value: 'tok',
        opts: {
          secure: false,
          sameSite: 'lax',
          path: '/',
          expires: expiresAt,
          maxAge: FOURTEEN_DAYS_S,
          httpOnly: true,
        },
      },
      {
        name: 'technic_csrf',
        value: csrfTokenFor('sid'),
        opts: {
          secure: false,
          sameSite: 'lax',
          path: '/',
          expires: expiresAt,
          maxAge: FOURTEEN_DAYS_S,
          httpOnly: false,
        },
      },
    ]);
  });

  it('sets Max-Age as the seconds left to the deadline, rounded down, and never negative', () => {
    // The browser applies Max-Age from ITS clock at the moment it receives the cookie, so a device
    // whose date runs far ahead does not read the absolute `Expires` as already past.
    const maxAgeAt = (deadline: Date): unknown[] => {
      const { reply, set } = fakeReply();
      setPortalSessionCookies(reply, { id: 'sid', token: 'tok', idleExpiresAt: deadline });
      return set.map((c) => c.opts.maxAge);
    };
    const now = Date.now();
    expect(maxAgeAt(new Date(now + 1900))).toEqual([1, 1]);
    expect(maxAgeAt(new Date(now + 60_000))).toEqual([60, 60]);
    // A deadline that has passed is 0, which the browser reads as «delete», not a negative number.
    expect(maxAgeAt(new Date(now - 5_000))).toEqual([0, 0]);
  });

  it('is Secure with the __Host- prefix in production', () => {
    cfg.isProd = true;
    const { reply, set } = fakeReply();
    setPortalSessionCookies(reply, { id: 'sid', token: 'tok', idleExpiresAt: expiresAt });
    expect(set.map((c) => c.name)).toEqual(['__Host-technic_session', '__Host-technic_csrf']);
    expect(set.every((c) => c.opts.secure === true && c.opts.path === '/')).toBe(true);
    // `__Host-` forbids a Domain attribute: the browser drops the cookie if there is one.
    expect(set.some((c) => 'domain' in c.opts)).toBe(false);
  });
});

describe('setRefreshCookie', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T10:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('carries Expires and Max-Age to the same deadline, on the auth path only', () => {
    const { reply, set } = fakeReply();
    const expiresAt = new Date('2026-12-21T10:00:00.000Z');
    setRefreshCookie(reply, 'refresh-token', expiresAt);
    expect(set).toEqual([
      {
        name: 'refresh_token',
        value: 'refresh-token',
        opts: {
          httpOnly: true,
          secure: false,
          sameSite: 'lax',
          path: '/api/v1/auth',
          expires: expiresAt,
          maxAge: 14 * 24 * 60 * 60,
        },
      },
    ]);
  });
});

describe('clearPortalSessionCookies', () => {
  it('clears both cookies on the path they were set on', () => {
    cfg.isProd = true;
    const { reply, cleared } = fakeReply();
    clearPortalSessionCookies(reply);
    expect(cleared.map((c) => c.name)).toEqual(['__Host-technic_session', '__Host-technic_csrf']);
    expect(cleared.every((c) => c.opts.path === '/' && c.opts.secure === true)).toBe(true);
  });
});

describe('readPortalSessionCookie', () => {
  it('reads the name of the current environment and ignores the other one', () => {
    const { req } = fakeRequest({
      cookies: { technic_session: 'dev', '__Host-technic_session': 'prod' },
    });
    expect(readPortalSessionCookie(req)).toBe('dev');
    cfg.isProd = true;
    expect(readPortalSessionCookie(req)).toBe('prod');
  });

  it('answers null for no cookie, an empty cookie and a request without a cookie jar', () => {
    expect(readPortalSessionCookie(fakeRequest({ cookies: {} }).req)).toBeNull();
    expect(
      readPortalSessionCookie(fakeRequest({ cookies: { technic_session: '' } }).req),
    ).toBeNull();
    expect(readPortalSessionCookie(fakeRequest({ cookies: null }).req)).toBeNull();
  });
});

describe('isUnsafeMethod', () => {
  it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'post'])('%s owes CSRF', (m) => {
    expect(isUnsafeMethod(m)).toBe(true);
  });
  it.each(['GET', 'HEAD', 'OPTIONS'])('%s does not', (m) => {
    expect(isUnsafeMethod(m)).toBe(false);
  });
});

describe('assertCsrfToken', () => {
  const sessionId = 'session-1';

  it('lets the session own value through', () => {
    const { req, warn } = fakeRequest({ headers: { 'x-csrf-token': csrfTokenFor(sessionId) } });
    expect(() => assertCsrfToken(req, sessionId)).not.toThrow();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['of another session', csrfTokenFor('session-2')],
    ['too short', 'abc'],
    ['too long', `${csrfTokenFor(sessionId)}x`],
  ])('refuses a value that is %s with csrf_failed', (_label, value) => {
    const headers: Record<string, string> = value === undefined ? {} : { 'x-csrf-token': value };
    const { req } = fakeRequest({ headers });
    expect(() => assertCsrfToken(req, sessionId)).toThrow(
      expect.objectContaining({ statusCode: 403, code: 'csrf_failed' }),
    );
  });

  it('logs which input failed and never the values', () => {
    const sent = 'attacker-chosen-value';
    const { req, warn } = fakeRequest({ headers: { 'x-csrf-token': sent } });
    expect(() => assertCsrfToken(req, sessionId)).toThrow();
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain('mismatch');
    expect(logged).not.toContain(sent);
    expect(logged).not.toContain(csrfTokenFor(sessionId));
  });
});

describe('assertSameSiteFetch', () => {
  it.each([undefined, 'same-origin', 'none'])('passes %s', (site) => {
    const headers: Record<string, string> = site === undefined ? {} : { 'sec-fetch-site': site };
    expect(() => assertSameSiteFetch(fakeRequest({ headers }).req)).not.toThrow();
  });

  it.each(['cross-site', 'same-site', 'anything-else', ''])(
    'refuses %j with cross_site_refused',
    (site) => {
      const { req, warn } = fakeRequest({ headers: { 'sec-fetch-site': site } });
      expect(() => assertSameSiteFetch(req)).toThrow(
        expect.objectContaining({ statusCode: 403, code: 'cross_site_refused' }),
      );
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ check: 'sec-fetch-site' }),
        expect.any(String),
      );
    },
  );

  it('holds in production and outside it alike', () => {
    for (const isProd of [false, true]) {
      cfg.isProd = isProd;
      const { req } = fakeRequest({ headers: { 'sec-fetch-site': 'cross-site' } });
      expect(() => assertSameSiteFetch(req)).toThrow();
    }
  });
});

describe('assertExpectedUser', () => {
  const sessionUser = '6f1c0e52-8f3a-4f0e-9d57-2b1b8c0a1e11';

  it('passes without the header: no claim, nothing to check', () => {
    expect(() => assertExpectedUser(fakeRequest({}).req, sessionUser)).not.toThrow();
  });

  it('passes the session user, whatever the case and the spaces around the id', () => {
    for (const value of [sessionUser, sessionUser.toUpperCase(), `  ${sessionUser} `]) {
      const { req, info } = fakeRequest({ headers: { 'x-expected-user': value } });
      expect(() => assertExpectedUser(req, sessionUser)).not.toThrow();
      expect(info).not.toHaveBeenCalled();
    }
  });

  it.each(['00000000-0000-4000-8000-000000000000', '', 'undefined', `${sessionUser}, other`])(
    'refuses %j with account_mismatch and logs both ids',
    (value) => {
      const { req, info } = fakeRequest({ headers: { 'x-expected-user': value } });
      expect(() => assertExpectedUser(req, sessionUser)).toThrow(
        expect.objectContaining({ statusCode: 403, code: 'account_mismatch' }),
      );
      expect(info).toHaveBeenCalledWith(
        { check: 'expected-user', expected: value, actual: sessionUser },
        expect.any(String),
      );
    },
  );
});
