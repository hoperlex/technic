import { describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import { PORTAL_CSRF_COOKIE_NAMES } from '@technic/contracts';
import { apiFetch, clear as clearSession, readCsrfToken, startSession } from '@shared/api';
import { authApi, useAuth } from '@entities/session';
import { apiError, json, mockHttp } from './http';
import { renderWithSession } from './render';
import { authUser } from './factories/auth';
import { setCsrfCookie, signInTab, stubPageReload } from './session-routes';

/**
 * The CSRF echo and the recovery of a lost CSRF cookie (ADR 0261, decisions 3 and 9).
 *
 * The cookie session is sent by the browser on its own, so every unsafe request has to prove it
 * comes from the portal: it echoes the value of the readable CSRF cookie in `X-CSRF-Token`. The
 * value is read at the moment of sending and never kept — the server re-issues the cookie on
 * `/auth/me` and on a password change, and a copy would go stale the first time another tab did
 * either.
 */

const USER_A = authUser({ id: 'user-a', email: 'a@example.test' });
const USER_B = authUser({ id: 'user-b', email: 'b@example.test' });
const CSRF_HEADER = 'x-csrf-token';

const csrfFailed = () => apiError(403, { code: 'csrf_failed', message: 'Токен CSRF не принят' });

describe('what goes with a request', () => {
  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('%s echoes the CSRF cookie', async (method) => {
    setCsrfCookie('echo-value');
    const http = mockHttp({ [`${method} /things`]: () => json({ ok: true }) });

    await apiFetch('/things', { method, body: method === 'DELETE' ? undefined : { a: 1 } });

    expect(http.lastCall(`${method} /things`)!.headers.get(CSRF_HEADER)).toBe('echo-value');
  });

  it('a GET carries none: it changes nothing, and the server asks nothing of it', async () => {
    setCsrfCookie('echo-value');
    const http = mockHttp({ 'GET /things': () => json({ ok: true }) });

    await apiFetch('/things');

    expect(http.lastCall('GET /things')!.headers.get(CSRF_HEADER)).toBeNull();
  });

  it('is read at the moment of sending: a re-issued cookie is used by the next request', async () => {
    const http = mockHttp({ 'POST /things': () => json({ ok: true }) });

    setCsrfCookie('first');
    await apiFetch('/things', { method: 'POST', body: {} });
    setCsrfCookie('second');
    await apiFetch('/things', { method: 'POST', body: {} });

    expect(http.calls.map((c) => c.headers.get(CSRF_HEADER))).toEqual(['first', 'second']);
  });

  it('with no cookie there is nothing to echo, and nothing is invented', async () => {
    const http = mockHttp({ 'POST /things': () => json({ ok: true }) });

    await apiFetch('/things', { method: 'POST', body: {} });

    expect(http.lastCall('POST /things')!.headers.get(CSRF_HEADER)).toBeNull();
  });

  it('the production name (__Host- prefix) is looked up first, the bare one after it', () => {
    const jar = vi.spyOn(document, 'cookie', 'get');
    const [prefixed, bare] = PORTAL_CSRF_COOKIE_NAMES;

    jar.mockReturnValue(`other=1; ${bare}=bare-value; ${prefixed}=prefixed-value`);
    expect(readCsrfToken()).toBe('prefixed-value');

    jar.mockReturnValue(`other=1; ${bare}=bare-value`);
    expect(readCsrfToken()).toBe('bare-value');

    // A cookie that merely ends in the name is not it, and an empty value is no value.
    jar.mockReturnValue(`x${bare}=nope; ${prefixed}=`);
    expect(readCsrfToken()).toBeNull();
    jar.mockRestore();
  });

  it('the session rides the cookie only: no Authorization, and cookies for this origin alone', async () => {
    const sent: RequestInit[] = [];
    vi.stubGlobal('fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(init ?? {});
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    try {
      startSession(USER_A.id);
      await apiFetch('/things', { method: 'POST', body: {} });
    } finally {
      vi.unstubAllGlobals();
    }

    // A base URL on another origin must never carry the cookie by accident: named, not defaulted.
    expect(sent[0]!.credentials).toBe('same-origin');
    const names = Object.keys(sent[0]!.headers as Record<string, string>).map((n) =>
      n.toLowerCase(),
    );
    expect(names).not.toContain('authorization');
  });
});

describe('a lost CSRF cookie: 403 csrf_failed', () => {
  it('reads /auth/me, which re-issues the cookie, and repeats the request once with the new value', async () => {
    setCsrfCookie('stale');
    let attempts = 0;
    const http = mockHttp({
      'POST /orders': () => (++attempts === 1 ? csrfFailed() : json({ ok: true })),
      'GET /auth/me': () => {
        // The server re-issues the cookie with the answer.
        setCsrfCookie('fresh');
        return json(USER_A);
      },
    });
    const seen = signInTab(USER_A);

    await apiFetch('/orders', { method: 'POST', body: {} });

    expect(
      http.calls.filter((c) => c.path === '/orders').map((c) => c.headers.get(CSRF_HEADER)),
    ).toEqual(['stale', 'fresh']);
    // `/auth/me` alone: the session is live, so no exchange and no rotation. It is the portal looking
    // after its own session, not the person's action.
    expect(http.countOf('GET /auth/me')).toBe(1);
    expect(http.lastCall('GET /auth/me')!.headers.get('x-background')).toBe('1');
    expect(seen.expired).toBe(0);
  });

  it('a second refusal is an error: the request is repeated once, not until it passes', async () => {
    const http = mockHttp({ 'POST /orders': csrfFailed, 'GET /auth/me': () => json(USER_A) });
    signInTab(USER_A);

    await expect(apiFetch('/orders', { method: 'POST', body: {} })).rejects.toMatchObject({
      status: 403,
      code: 'csrf_failed',
    });

    expect(http.countOf('POST /orders')).toBe(2);
    expect(http.countOf('GET /auth/me')).toBe(1);
  });

  it('another account in this browser is an account switch: no retry, the tab reloads', async () => {
    const reload = stubPageReload();
    const http = mockHttp({ 'POST /orders': csrfFailed, 'GET /auth/me': () => json(USER_B) });
    signInTab(USER_A);

    await expect(apiFetch('/orders', { method: 'POST', body: {} })).rejects.toMatchObject({
      code: 'csrf_failed',
    });

    expect(http.countOf('POST /orders')).toBe(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('the session changed while /auth/me was in flight: no retry, no reload', async () => {
    const reload = stubPageReload();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const http = mockHttp({
      'POST /orders': csrfFailed,
      'GET /auth/me': async () => {
        await held;
        return json(USER_A);
      },
    });
    signInTab(USER_A);

    const pending = apiFetch('/orders', { method: 'POST', body: {} }).catch((e: unknown) => e);
    await waitFor(() => expect(http.countOf('GET /auth/me')).toBe(1));
    clearSession();
    startSession(USER_B.id);
    release();
    await pending;

    expect(http.countOf('POST /orders')).toBe(1);
    expect(reload).not.toHaveBeenCalled();
  });

  it('a tab that holds no account does not guess: no /auth/me, no retry', async () => {
    const http = mockHttp({ 'POST /orders': csrfFailed });

    await expect(apiFetch('/orders', { method: 'POST', body: {} })).rejects.toMatchObject({
      code: 'csrf_failed',
    });

    expect(http.countOf('POST /orders')).toBe(1);
  });

  it('recovers a sign-out as well: a request that asked for no 401 check still gets this one', async () => {
    let attempts = 0;
    const http = mockHttp({
      'POST /auth/logout': () => (++attempts === 1 ? csrfFailed() : json({ ok: true })),
      'GET /auth/me': () => json(USER_A),
    });
    signInTab(USER_A);

    await authApi.logout();

    expect(http.countOf('POST /auth/logout')).toBe(2);
  });
});

describe('refusals that are not a lost cookie', () => {
  it.each(['origin_mismatch', 'cross_site_refused', 'forbidden'])(
    '403 %s is an error: no /auth/me, no retry',
    async (code) => {
      const http = mockHttp({
        'POST /orders': () => apiError(403, { code, message: 'Отказ' }),
      });
      signInTab(USER_A);

      // `origin_mismatch` is a server whose `PUBLIC_ORIGIN` drifted from the address people open:
      // every write is refused, and repeating changes nothing but hides the cause.
      await expect(apiFetch('/orders', { method: 'POST', body: {} })).rejects.toMatchObject({
        status: 403,
        code,
      });

      expect(http.countOf('POST /orders')).toBe(1);
      expect(http.countOf('GET /auth/me')).toBe(0);
    },
  );
});

describe('signing out', () => {
  function SignOut() {
    const { user, status, logout } = useAuth();
    return (
      <div>
        <div>{status === 'authenticated' ? user!.email : `сессия: ${status}`}</div>
        <button type="button" onClick={() => void logout()}>
          выйти
        </button>
      </div>
    );
  }

  it('echoes the CSRF cookie like any unsafe request', async () => {
    setCsrfCookie('echo-value');
    const http = mockHttp({ 'POST /auth/logout': () => json({ ok: true }) });
    startSession(USER_A.id);

    await authApi.logout();

    expect(http.lastCall('POST /auth/logout')!.headers.get(CSRF_HEADER)).toBe('echo-value');
  });

  it('clears the tab whatever the server answers', async () => {
    const http = mockHttp({
      'GET /auth/me': () => json(USER_A),
      'POST /auth/logout': () => apiError(500, { code: 'error', message: 'сбой' }),
    });
    renderWithSession(<SignOut />);
    await screen.findByText('a@example.test');

    screen.getByText('выйти').click();

    await screen.findByText('сессия: unauthenticated');
    expect(http.countOf('POST /auth/logout')).toBe(1);
  });
});
