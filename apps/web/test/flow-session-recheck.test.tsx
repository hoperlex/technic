import { afterEach, describe, expect, it } from 'vitest';
import { waitFor } from '@testing-library/react';
import {
  __resetMaintenanceModeForTests,
  apiFetch,
  clear as clearSession,
  isMaintenanceModeActive,
  onExpired,
  startSession,
} from '@shared/api';
import { apiError, json, mockHttp } from './http';
import { authUser } from './factories/auth';
import { noSession, signInTab, stubPageReload, unauthorized } from './session-routes';

/**
 * A 401 in the middle of work (ADR 0261, decision 9): before the session is declared over, the
 * browser's current cookies are asked by the same sequence a tab bootstraps with.
 *
 * What a 401 can mean here is the whole point. Usually the request left with a cookie that another
 * tab has replaced since (a password changed there, an exchange) — the session is alive, and the
 * request is repeated once. Sometimes the session really is gone — and then, and only then, the tab
 * goes to the login form. A server that cannot answer is neither: the session stays, and only the
 * action fails.
 */

const USER_A = authUser({ id: 'user-a', email: 'a@example.test' });
const USER_B = authUser({ id: 'user-b', email: 'b@example.test' });
const OK = () => json({ items: [], total: 0, page: 1, pageSize: 100 });

afterEach(() => __resetMaintenanceModeForTests());

/** Sign the tab in as the first user and watch how its session is announced. */
const signedIn = (user = USER_A) => signInTab(user);

describe('the session is alive: only the cookie was replaced', () => {
  it('repeats the request once and publishes the account the check brought', async () => {
    let attempts = 0;
    const http = mockHttp({
      'GET /objects': () => (++attempts === 1 ? unauthorized() : OK()),
      'GET /auth/me': () => json(USER_A),
    });
    const state = signedIn();

    await apiFetch('/objects');

    expect(attempts).toBe(2);
    expect(http.countOf('GET /auth/me')).toBe(1);
    expect(state.expired).toBe(0);
    // Rights may have changed while the cookie was being replaced: the answer reaches the screen.
    expect(state.published).toEqual([USER_A]);
  });

  it('repeats it ONCE: a second 401 is the answer and neither checks again nor ends the session', async () => {
    const http = mockHttp({ 'GET /objects': unauthorized, 'GET /auth/me': () => json(USER_A) });
    const state = signedIn();

    await expect(apiFetch('/objects')).rejects.toMatchObject({ status: 401 });

    expect(http.countOf('GET /objects')).toBe(2);
    expect(http.countOf('GET /auth/me')).toBe(1);
    expect(state.expired).toBe(0);
  });

  it('does not check requests that asked not to be checked (sign-in endpoints)', async () => {
    const http = mockHttp({ 'POST /auth/login': unauthorized });
    signedIn();

    await expect(
      apiFetch('/auth/login', { method: 'POST', body: {}, noRecheck: true }),
    ).rejects.toMatchObject({ status: 401 });

    expect(http.countOf('GET /auth/me')).toBe(0);
  });

  it('a tab that holds no account has no session to confirm or to end', async () => {
    const http = mockHttp({ 'GET /objects': unauthorized });
    let expired = 0;
    onExpired(() => {
      expired += 1;
    });

    await expect(apiFetch('/objects')).rejects.toMatchObject({ status: 401 });

    expect(http.countOf('GET /auth/me')).toBe(0);
    expect(expired).toBe(0);
  });

  it('parallel 401s share one sequence', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const seen: Record<string, number> = {};
    const http = mockHttp({
      'GET /a': () => ((seen.a = (seen.a ?? 0) + 1) === 1 ? unauthorized() : OK()),
      'GET /b': () => ((seen.b = (seen.b ?? 0) + 1) === 1 ? unauthorized() : OK()),
      'GET /auth/me': async () => {
        await held;
        return json(USER_A);
      },
    });
    signedIn();

    const both = Promise.all([apiFetch('/a'), apiFetch('/b')]);
    await waitFor(() => expect(http.countOf('GET /auth/me')).toBe(1));
    // Give the second request time to meet its 401 while the first check is still waiting.
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await both;

    expect(http.countOf('GET /auth/me')).toBe(1);
    expect(seen).toEqual({ a: 2, b: 2 });
  });
});

describe('the session is over', () => {
  it('no session at all: the exchange has nothing to swap, the tab is told once, the 401 stands', async () => {
    const http = mockHttp({
      'GET /objects': unauthorized,
      'GET /auth/me': unauthorized,
      'POST /auth/session': noSession,
    });
    const state = signedIn();

    await expect(apiFetch('/objects')).rejects.toMatchObject({ status: 401 });

    expect(state.expired).toBe(1);
    expect(http.countOf('GET /objects')).toBe(1);
  });

  it('an exchange the server refuses outright (403) is a verdict: the session ends', async () => {
    sessionStorage.setItem('technic.server-older-reload', '1');
    mockHttp({
      'GET /objects': unauthorized,
      'GET /auth/me': unauthorized,
      'POST /auth/session': () =>
        apiError(403, { code: 'origin_mismatch', message: 'Источник не принят' }),
    });
    const state = signedIn();

    await expect(apiFetch('/objects')).rejects.toMatchObject({ status: 401 });

    // Keeping a dead session on the screen would have every action answer «Требуется авторизация».
    expect(state.expired).toBe(1);
  });

  it('another account is signed in in this browser: the tab reloads, it neither repeats for them nor ends', async () => {
    const reload = stubPageReload();
    const http = mockHttp({ 'GET /objects': unauthorized, 'GET /auth/me': () => json(USER_B) });
    const state = signedIn(USER_A);

    await expect(apiFetch('/objects')).rejects.toMatchObject({ status: 401 });

    // The request is not repeated with the other person's cookie, and their account is not shown
    // to the tab of the first. The session is not over — the browser holds a live one, only not this
    // tab's — so nothing is «ended»: the tab starts over under the account that really is there,
    // the same as after a lost CSRF cookie and on the rights-changed signal.
    expect(http.countOf('GET /objects')).toBe(1);
    expect(state.published).toEqual([]);
    expect(state.expired).toBe(0);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('the session changed meanwhile: nothing of the old one is ended or repeated', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const http = mockHttp({
      'GET /objects': unauthorized,
      'GET /auth/me': async () => {
        await held;
        return json(USER_A);
      },
    });
    const state = signedIn(USER_A);

    const pending = apiFetch('/objects').catch((e: unknown) => e);
    await waitFor(() => expect(http.countOf('GET /auth/me')).toBe(1));
    clearSession();
    startSession(USER_B.id);
    release();
    await pending;

    expect(http.countOf('GET /objects')).toBe(1);
    expect(state.expired).toBe(0);
  });
});

describe('the server cannot answer (ADR 0233): the session stays', () => {
  it.each([502, 503, 504])('a %i from /auth/me fails only the action', async (status) => {
    mockHttp({
      'GET /objects': unauthorized,
      'GET /auth/me': () => apiError(status, { code: 'db_unavailable', message: 'нет базы' }),
    });
    const state = signedIn();

    await expect(apiFetch('/objects')).rejects.toMatchObject({
      code: 'server_unreachable',
      status: 503,
    });

    expect(state.expired).toBe(0);
  });

  it('no answer at all from /auth/me keeps the session as well', async () => {
    mockHttp({
      'GET /objects': unauthorized,
      'GET /auth/me': () => {
        throw new TypeError('Failed to fetch');
      },
    });
    const state = signedIn();

    await expect(apiFetch('/objects')).rejects.toMatchObject({ code: 'server_unreachable' });

    expect(state.expired).toBe(0);
  });

  it('a 502 from the exchange is no verdict either', async () => {
    mockHttp({
      'GET /objects': unauthorized,
      'GET /auth/me': unauthorized,
      'POST /auth/session': () => apiError(502, { code: 'bad_gateway', message: 'шлюз' }),
    });
    const state = signedIn();

    await expect(apiFetch('/objects')).rejects.toMatchObject({ code: 'server_unreachable' });

    expect(state.expired).toBe(0);
  });

  it('the rate limit of the exchange (429) is no verdict either', async () => {
    mockHttp({
      'GET /objects': unauthorized,
      'GET /auth/me': unauthorized,
      'POST /auth/session': () => apiError(429, { code: 'rate_limited', message: 'Слишком часто' }),
    });
    const state = signedIn();

    await expect(apiFetch('/objects')).rejects.toMatchObject({ code: 'server_unreachable' });

    expect(state.expired).toBe(0);
  });

  it('the maintenance gate closes the portal and does not end the session', async () => {
    mockHttp({
      'GET /objects': unauthorized,
      'GET /auth/me': () =>
        apiError(503, { code: 'maintenance_mode', message: 'Портал закрыт на технические работы' }),
    });
    const state = signedIn();

    await expect(apiFetch('/objects')).rejects.toMatchObject({ status: 503 });

    expect(isMaintenanceModeActive()).toBe(true);
    expect(state.expired).toBe(0);
  });

  it('a 500 of the exchange is no verdict either', async () => {
    mockHttp({
      'GET /objects': unauthorized,
      'GET /auth/me': unauthorized,
      'POST /auth/session': () => apiError(500, { code: 'error', message: 'сбой' }),
    });
    const state = signedIn();

    await expect(apiFetch('/objects')).rejects.toMatchObject({ status: 401 });

    expect(state.expired).toBe(0);
  });

  it('a 500 from /auth/me is not a verdict on the session: the tab stays, the 401 stands', async () => {
    mockHttp({
      'GET /objects': unauthorized,
      'GET /auth/me': () => apiError(500, { code: 'error', message: 'сбой' }),
    });
    const state = signedIn();

    await expect(apiFetch('/objects')).rejects.toMatchObject({ status: 401 });

    expect(state.expired).toBe(0);
  });
});
