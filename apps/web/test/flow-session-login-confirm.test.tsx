import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import {
  __resetMaintenanceModeForTests,
  clear as clearSession,
  currentUserId,
  isMaintenanceModeActive,
  startSession,
} from '@shared/api';
import { authApi, useAuth } from '@entities/session';
import { apiError, json, mockHttp } from './http';
import { renderWithSession } from './render';
import { authUser, loginResponse } from './factories/auth';
import { noSession, pageReplace, stubPageReload, unauthorized } from './session-routes';
import { waitFor } from '@testing-library/react';

/**
 * Confirming a sign-in by `/auth/me` (ADR 0261, decision 9). The sign-in has succeeded: the server
 * has set the cookies. The confirmation exists for exactly one answer — a 401, which means the
 * cookie did not come back, which means a server older than this client. A server that cannot answer
 * is not that, and showing an error under the login form while the browser is in fact signed in
 * would tell the person the opposite of the truth.
 */

const USER = authUser({ id: 'user-a', email: 'a@example.test', lastName: 'Из входа' });
const ME = authUser({ id: 'user-a', email: 'a@example.test', lastName: 'Из me' });

const unavailable = () => apiError(503, { code: 'db_unavailable', message: 'нет базы' });

afterEach(() => {
  vi.useRealTimers();
  __resetMaintenanceModeForTests();
});

/** Fake timers for the pauses only: the mock network answers in microtasks. */
const useClock = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
const login = () => authApi.login({ email: USER.email, password: 'pass' });

describe('a sign-in whose confirmation cannot be read', () => {
  it('takes the account of /auth/me when it answers', async () => {
    const http = mockHttp({
      'POST /auth/login': () => json(loginResponse(USER)),
      'GET /auth/me': () => json(ME),
    });

    const result = await login();

    expect(result.user.lastName).toBe('Из me');
    // The portal confirming its own session, not the person acting: background.
    expect(http.lastCall('GET /auth/me')!.headers.get('X-Background')).toBe('1');
  });

  it('waits out a server that cannot answer, a few short pauses, then takes the account', async () => {
    useClock();
    let asked = 0;
    const http = mockHttp({
      'POST /auth/login': () => json(loginResponse(USER)),
      'GET /auth/me': () => (++asked <= 2 ? unavailable() : json(ME)),
    });

    const pending = login();
    await vi.advanceTimersByTimeAsync(0);
    expect(http.countOf('GET /auth/me')).toBe(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(http.countOf('GET /auth/me')).toBe(2);
    await vi.advanceTimersByTimeAsync(1_000);

    expect((await pending).user.lastName).toBe('Из me');
    expect(http.countOf('GET /auth/me')).toBe(3);
  });

  it.each([
    ['a 503 that never clears', unavailable],
    ['a 502', () => apiError(502, { code: 'bad_gateway', message: 'шлюз' })],
    ['the rate limit', () => apiError(429, { code: 'rate_limited', message: 'Слишком часто' })],
    [
      'no answer at all',
      () => {
        throw new TypeError('Failed to fetch');
      },
    ],
  ])('%s: goes on with the account of the sign-in and shows no error', async (_name, answer) => {
    useClock();
    const reload = stubPageReload();
    const http = mockHttp({
      'POST /auth/login': () => json(loginResponse(USER)),
      'GET /auth/me': answer,
    });

    const pending = login();
    await vi.advanceTimersByTimeAsync(10_000);

    expect((await pending).user.lastName).toBe('Из входа');
    // The first try and three more after 0.5, 1 and 2 s.
    expect(http.countOf('GET /auth/me')).toBe(4);
    expect(reload).not.toHaveBeenCalled();
  });

  it('the maintenance gate: the boundary takes over, the sign-in is not turned into an error', async () => {
    const http = mockHttp({
      'POST /auth/login': () => json(loginResponse(USER)),
      'GET /auth/me': () =>
        apiError(503, { code: 'maintenance_mode', message: 'Портал закрыт на технические работы' }),
    });

    const result = await login();

    expect(result.user.lastName).toBe('Из входа');
    expect(isMaintenanceModeActive()).toBe(true);
    // No retry against a closed portal.
    expect(http.countOf('GET /auth/me')).toBe(1);
  });

  it('a refusal that is not a 401 does not read as «the server is older»', async () => {
    const reload = stubPageReload();
    mockHttp({
      'POST /auth/login': () => json(loginResponse(USER)),
      'GET /auth/me': () => apiError(500, { code: 'error', message: 'сбой' }),
    });

    expect((await login()).user.lastName).toBe('Из входа');
    expect(reload).not.toHaveBeenCalled();
  });

  it('another account in the browser than the sign-in returned: reload, no adoption, nothing announced', async () => {
    const reload = stubPageReload();
    const heard: unknown[] = [];
    const tab = new BroadcastChannel('technic-session');
    tab.addEventListener('message', (event) => heard.push(event.data));
    mockHttp({
      'POST /auth/login': () => json(loginResponse(USER)),
      // Another tab of the browser signed in as somebody else a moment after this sign-in.
      'GET /auth/me': () => json(authUser({ id: 'user-b', email: 'b@example.test' })),
    });

    await expect(login()).rejects.toMatchObject({ code: 'session_changed' });
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Taking the account of /auth/me in silence would show it under the one the person typed.
    expect(reload).toHaveBeenCalledTimes(1);
    expect(heard).toEqual([]);
    expect(currentUserId()).toBeNull();
    tab.close();
  });

  it('the session changed while it was asked: the sign-in is void, and the other session is left alone', async () => {
    const heard: unknown[] = [];
    const tab = new BroadcastChannel('technic-session');
    tab.addEventListener('message', (event) => heard.push(event.data));
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const http = mockHttp({
      'POST /auth/login': () => json(loginResponse(USER)),
      'GET /auth/me': async () => {
        await held;
        return json(ME);
      },
    });

    const pending = login().catch((error: unknown) => error);
    await waitFor(() => expect(http.countOf('GET /auth/me')).toBe(1));
    // Another sign-in in this tab took the session over while the first was being confirmed.
    clearSession();
    startSession('user-b');
    release();

    expect(await pending).toMatchObject({ code: 'session_changed' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(heard).toEqual([]);
    // The newer session is not ours to end.
    expect(currentUserId()).toBe('user-b');
    tab.close();
  });

  it('only a 401 is the rollback: one reload, and the sign-in fails', async () => {
    useClock();
    const reload = stubPageReload();
    const http = mockHttp({
      'POST /auth/login': () => json(loginResponse(USER)),
      'GET /auth/me': unauthorized,
    });

    await expect(login()).rejects.toMatchObject({ status: 401 });
    // The reload of a rolled-back server waits a random pause of up to ten seconds, and returns to
    // the address the tab was on (`location.replace`).
    await vi.advanceTimersByTimeAsync(10_000);

    expect(pageReplace()).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
    expect(http.countOf('GET /auth/me')).toBe(1);
  });

  it('through the form: the portal opens signed in, with no error, though /auth/me stays down', async () => {
    let signedIn = false;
    mockHttp({
      'GET /auth/me': () => (signedIn ? unavailable() : unauthorized()),
      'POST /auth/session': noSession,
      'POST /auth/login': () => {
        signedIn = true;
        return json(loginResponse(USER));
      },
    });
    function Form() {
      const { user, status, login: signIn } = useAuth();
      return (
        <div>
          <div>{status === 'authenticated' ? user!.lastName : `сессия: ${status}`}</div>
          <button type="button" onClick={() => void signIn(USER.email, 'pass')}>
            войти
          </button>
        </div>
      );
    }
    renderWithSession(<Form />);
    await screen.findByText('сессия: unauthenticated');

    screen.getByText('войти').click();

    // Three pauses of 0.5, 1 and 2 s run in real time here.
    expect(await screen.findByText('Из входа', {}, { timeout: 6_000 })).toBeTruthy();
  });
});
