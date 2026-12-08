import { afterEach, describe, expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/react';
import { EXPECTED_USER_HEADER } from '@technic/contracts';
import {
  apiFetch,
  checkSession,
  clear as clearSession,
  reloadForAccountSwitch,
  startSession,
} from '@shared/api';
import { authApi } from '@entities/session';
import { apiError, json, mockHttp } from './http';
import { authUser, loginResponse } from './factories/auth';
import { noSession, signInTab, stubPageReload, unauthorized } from './session-routes';

/**
 * The tab's claim about whose session it is (`X-Expected-User`, ADR 0261, decision 9).
 *
 * The session cookie is shared by every tab of a browser. A tab that still shows account A, after
 * another tab has signed in as B, would send every request as B: no 401, no lost CSRF cookie, no
 * rights-changed signal — nothing but the data of the wrong person on the screen and the writes of
 * the wrong person on the server. So the tab says whom it believes it is, and the server refuses a
 * request whose claim differs from the session's account. The one request that must NOT claim is the
 * one that asks who is signed in: a tab that was refused for asking could never learn the answer.
 */

const USER_A = authUser({ id: 'user-a', email: 'a@example.test' });
const USER_B = authUser({ id: 'user-b', email: 'b@example.test' });
const CLAIM = EXPECTED_USER_HEADER.toLowerCase();
const mismatch = () =>
  apiError(403, { code: 'account_mismatch', message: 'Вы вошли под другой учётной записью' });

describe('the claim goes with every ordinary request', () => {
  it.each(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])(
    '%s names the account of the tab',
    async (method) => {
      const http = mockHttp({ [`${method} /things`]: () => json({ ok: true }) });
      signInTab(USER_A);

      await apiFetch('/things', {
        method,
        body: method === 'GET' || method === 'DELETE' ? undefined : {},
      });

      expect(http.lastCall(`${method} /things`)!.headers.get(CLAIM)).toBe(USER_A.id);
    },
  );

  it('a download carries it as well: a file of the wrong person is the same leak', async () => {
    const http = mockHttp({ 'GET /files/one': () => json({ ok: true }) });
    signInTab(USER_A);

    await apiFetch('/files/one', { background: true });

    expect(http.lastCall('GET /files/one')!.headers.get(CLAIM)).toBe(USER_A.id);
  });

  it('a tab that holds no account sends nothing — and never an empty claim', async () => {
    const http = mockHttp({ 'GET /things': () => json({ ok: true }) });

    await apiFetch('/things');

    // The server counts an empty claim as a mismatch.
    expect(http.lastCall('GET /things')!.headers.has(CLAIM)).toBe(false);
  });

  it('follows the account of the tab: a new sign-in is a new claim', async () => {
    const http = mockHttp({ 'GET /things': () => json({ ok: true }) });
    startSession(USER_A.id);
    await apiFetch('/things');
    clearSession();
    startSession(USER_B.id);
    await apiFetch('/things');

    expect(http.calls.map((c) => c.headers.get(CLAIM))).toEqual([USER_A.id, USER_B.id]);
  });

  it('the repeat of a request after a re-check carries it too', async () => {
    let attempts = 0;
    const http = mockHttp({
      'GET /things': () => (++attempts === 1 ? unauthorized() : json({ ok: true })),
      'GET /auth/me': () => json(USER_A),
    });
    signInTab(USER_A);

    await apiFetch('/things');

    expect(http.calls.filter((c) => c.path === '/things').map((c) => c.headers.get(CLAIM))).toEqual(
      [USER_A.id, USER_A.id],
    );
  });
});

describe('the requests that ask who is signed in make no claim', () => {
  it('the whole re-check of a 401: /auth/me, the exchange and /auth/me again', async () => {
    const http = mockHttp({
      'GET /things': unauthorized,
      'GET /auth/me': unauthorized,
      'POST /auth/session': noSession,
    });
    signInTab(USER_A);

    await expect(apiFetch('/things')).rejects.toMatchObject({ status: 401 });

    // The request itself claims; every request of the sequence that follows it does not.
    expect(http.calls.map((c) => [c.method, c.path, c.headers.has(CLAIM)])).toEqual([
      ['GET', '/things', true],
      ['GET', '/auth/me', false],
      ['POST', '/auth/session', false],
      ['GET', '/auth/me', false],
    ]);
  });

  it('the bootstrap of a tab, which holds no account yet, and a check made later by a tab that does', async () => {
    const http = mockHttp({ 'GET /auth/me': () => json(USER_A) });

    await checkSession();
    signInTab(USER_A);
    await checkSession();

    expect(http.calls.map((c) => c.headers.has(CLAIM))).toEqual([false, false]);
  });

  it('the sign-in, its confirmation and the sign-out, even when the tab holds another account', async () => {
    const http = mockHttp({
      'POST /auth/login': () => json(loginResponse(USER_B)),
      'GET /auth/me': () => json(USER_B),
      'POST /auth/logout': () => json({ ok: true }),
    });
    signInTab(USER_A);

    await authApi.login({ email: USER_B.email, password: 'pass' });
    await authApi.logout();

    expect(http.calls.map((c) => [c.method, c.path, c.headers.has(CLAIM)])).toEqual([
      ['POST', '/auth/login', false],
      ['GET', '/auth/me', false],
      ['POST', '/auth/logout', false],
    ]);
  });

  it('the screen asking «who am I» (authApi.me)', async () => {
    const http = mockHttp({ 'GET /auth/me': () => json(USER_B) });
    signInTab(USER_A);

    await authApi.me();

    expect(http.lastCall('GET /auth/me')!.headers.has(CLAIM)).toBe(false);
  });

  it('the recovery of a lost CSRF cookie', async () => {
    let attempts = 0;
    const http = mockHttp({
      'POST /orders': () =>
        ++attempts === 1
          ? apiError(403, { code: 'csrf_failed', message: 'Токен CSRF не принят' })
          : json({ ok: true }),
      'GET /auth/me': () => json(USER_A),
    });
    signInTab(USER_A);

    await apiFetch('/orders', { method: 'POST', body: {} });

    expect(http.calls.map((c) => [c.path, c.headers.has(CLAIM)])).toEqual([
      ['/orders', true],
      ['/auth/me', false],
      ['/orders', true],
    ]);
  });
});

describe('403 account_mismatch', () => {
  it('is an account switch: exactly one reload, no retry, no questions asked of the server', async () => {
    const reload = stubPageReload();
    const http = mockHttp({ 'POST /orders': mismatch });
    signInTab(USER_A);

    await expect(apiFetch('/orders', { method: 'POST', body: {} })).rejects.toMatchObject({
      status: 403,
      code: 'account_mismatch',
    });

    expect(reload).toHaveBeenCalledTimes(1);
    // Repeating it would send the write under the other person's cookie, which is exactly what the
    // claim exists to stop; and `/auth/me` would only confirm what the tab is about to reload for.
    expect(http.calls.map((c) => c.path)).toEqual(['/orders']);
  });

  it('a read is refused the same way, and a refusal that outlived its session is ignored', async () => {
    const reload = stubPageReload();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const http = mockHttp({
      'GET /things': async () => {
        await held;
        return mismatch();
      },
    });
    signInTab(USER_A);

    const pending = apiFetch('/things').catch((e: unknown) => e);
    await waitFor(() => expect(http.countOf('GET /things')).toBe(1));
    // This tab signs out and in as B while the refusal is on its way: it belongs to the old session.
    clearSession();
    startSession(USER_B.id);
    release();
    await pending;

    expect(reload).not.toHaveBeenCalled();
  });

  it('also a request that asked for no 401 check: the account does not depend on what is asked', async () => {
    const reload = stubPageReload();
    mockHttp({ 'POST /orders': mismatch });
    signInTab(USER_A);

    await expect(
      apiFetch('/orders', { method: 'POST', body: {}, noRecheck: true }),
    ).rejects.toMatchObject({ code: 'account_mismatch' });

    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('is not a lost CSRF cookie: no recovery is attempted', async () => {
    mockHttp({ 'POST /orders': mismatch });
    stubPageReload();
    const seen = signInTab(USER_A);

    await expect(apiFetch('/orders', { method: 'POST', body: {} })).rejects.toBeTruthy();

    expect(seen.published).toEqual([]);
    expect(seen.expired).toBe(0);
  });
});

describe('a reload that would loop', () => {
  afterEach(() => vi.useRealTimers());

  it('a second account switch within ten seconds shows the error instead of reloading', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const reload = stubPageReload();
    const http = mockHttp({ 'POST /orders': mismatch });
    signInTab(USER_A);
    const order = () => apiFetch('/orders', { method: 'POST', body: {} });

    await expect(order()).rejects.toMatchObject({ code: 'account_mismatch' });
    expect(reload).toHaveBeenCalledTimes(1);

    // The reload came back to the same refusal: more of the same would loop. The person gets the
    // refusal the transport throws, which is the error they can read.
    vi.setSystemTime(Date.now() + 9_000);
    await expect(order()).rejects.toMatchObject({ status: 403, code: 'account_mismatch' });
    expect(reload).toHaveBeenCalledTimes(1);

    // A later mismatch is a new account switch.
    vi.setSystemTime(Date.now() + 2_000);
    await expect(order()).rejects.toMatchObject({ code: 'account_mismatch' });
    expect(reload).toHaveBeenCalledTimes(2);
    expect(http.countOf('POST /orders')).toBe(3);
  });

  it('every way of finding another account shares one guard', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const reload = stubPageReload();

    expect(reloadForAccountSwitch()).toBe(true);
    expect(reloadForAccountSwitch()).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 10_000);
    expect(reloadForAccountSwitch()).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('with no storage there is no guard, and the reload goes ahead', () => {
    const reload = stubPageReload();
    const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage disabled');
    });

    // The guard stands against a loop that a server defect would cause; a browser that cannot keep
    // it must still be able to leave the account it no longer holds.
    expect(reloadForAccountSwitch()).toBe(true);

    expect(reload).toHaveBeenCalledTimes(1);
    read.mockRestore();
  });
});

describe('a tab out of sight is not reloaded while nobody looks at it', () => {
  /** The visibility of the document; jsdom has no way to change it by itself. */
  function pinVisibility(initial: 'visible' | 'hidden') {
    let state = initial;
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    return (next: 'visible' | 'hidden') => {
      state = next;
      document.dispatchEvent(new Event('visibilitychange'));
    };
  }

  afterEach(() => {
    delete (document as { visibilityState?: unknown }).visibilityState;
  });

  it('a refusal for the account, in a hidden tab, reloads it when it comes back — once', async () => {
    const reload = stubPageReload();
    mockHttp({ 'POST /orders': mismatch });
    signInTab(USER_A);
    const show = pinVisibility('hidden');

    await expect(apiFetch('/orders', { method: 'POST', body: {} })).rejects.toMatchObject({
      code: 'account_mismatch',
    });
    expect(reload).not.toHaveBeenCalled();

    show('visible');
    expect(reload).toHaveBeenCalledTimes(1);
    // The mark is spent.
    show('visible');
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('another account found by the re-check of a 401 waits for the tab to come back as well', async () => {
    const reload = stubPageReload();
    mockHttp({ 'GET /things': unauthorized, 'GET /auth/me': () => json(USER_B) });
    signInTab(USER_A);
    const show = pinVisibility('hidden');

    await expect(apiFetch('/things')).rejects.toMatchObject({ status: 401 });
    expect(reload).not.toHaveBeenCalled();

    show('visible');
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('still hidden when the visibility changes: it waits for the next change', async () => {
    const reload = stubPageReload();
    const show = pinVisibility('hidden');

    expect(reloadForAccountSwitch()).toBe(false);
    show('hidden');
    expect(reload).not.toHaveBeenCalled();

    show('visible');
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
