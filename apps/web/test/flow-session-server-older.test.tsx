import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, screen } from '@testing-library/react';
import { apiFetch, checkSession, onExpired, reloadForOlderServer, startSession } from '@shared/api';
import { authApi, resetAuthBootstrap, useAuth } from '@entities/session';
import { apiError, json, mockHttp } from './http';
import { renderWithSession } from './render';
import { authUser, loginResponse } from './factories/auth';
import { noSession, signedInRoutes, stubPageReload, unauthorized } from './session-routes';

/**
 * A server older than the client (ADR 0261, decision 9): stage 1 was rolled back while tabs still
 * run the new client.
 *
 * The old server reads only `Authorization`, so to the new client every request is a 401, a sign-in
 * returns a token the client discards, and the exchange answers 404. The one cure is one hard reload
 * that fetches the old client — guarded by a `sessionStorage` flag, because a reload that comes back
 * to the same refusal must not loop. Without the exchange in the re-check a plain `/auth/me` would
 * throw every loaded tab to the login form instead: the old API answers it with a 401 before any
 * rule about the exchange could fire.
 *
 * The reload waits a random pause of up to ten seconds. Every tab of the browser finds the old
 * server in the same second, and each reload ends in the old client's `/auth/refresh` with the one
 * refresh cookie the tabs share; the old server has no grace window for a token replaced a moment
 * ago and revokes the whole family as a replay. Spread over ten seconds, each tab reads the cookie
 * jar after the previous one has stored its successor. The clock is fake here for the pause only:
 * the mock network answers in microtasks.
 */

const USER = authUser({ id: 'user-a', email: 'a@example.test' });
/** The longest pause before the reload; the portal picks a random one below it. */
const JITTER_MS = 10_000;
const useClock = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
/** Move the fake clock and let everything it wakes run, inside `act` for the React tree. */
const elapse = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const OLD_SERVER_EXCHANGE = () =>
  apiError(404, { code: 'not_found', message: 'Route POST:/api/v1/auth/session not found' });

function Who() {
  const { user, status } = useAuth();
  return <div>{status === 'authenticated' ? user!.email : `сессия: ${status}`}</div>;
}

describe('an exchange 404 means the server is older than this client', () => {
  it('a loaded tab opens against the old server: exactly one reload, not a loop', async () => {
    useClock();
    const reload = stubPageReload();
    mockHttp({ 'GET /auth/me': unauthorized, 'POST /auth/session': OLD_SERVER_EXCHANGE });

    const first = renderWithSession(<Who />);
    await elapse(0);
    // The login form shows while the tab waits for its turn; the reload is not at once.
    expect(screen.getByText('сессия: unauthenticated')).toBeTruthy();
    expect(reload).not.toHaveBeenCalled();
    await elapse(JITTER_MS);
    expect(reload).toHaveBeenCalledTimes(1);

    // The reloaded page is a fresh bootstrap: the tab's module state is gone, but `sessionStorage`
    // stays. If it comes back to the same refusal, the flag stops a second reload and the login form
    // is what the person gets.
    first.unmount();
    resetAuthBootstrap();
    const http = mockHttp({
      'GET /auth/me': unauthorized,
      'POST /auth/session': OLD_SERVER_EXCHANGE,
    });
    renderWithSession(<Who />);
    await elapse(JITTER_MS);
    expect(screen.getByText('сессия: unauthenticated')).toBeTruthy();
    expect(http.countOf('POST /auth/session')).toBe(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('the reload waits a random pause below ten seconds, the tabs of one browser do not go together', async () => {
    useClock();
    const reload = stubPageReload();
    mockHttp({ 'GET /auth/me': unauthorized, 'POST /auth/session': OLD_SERVER_EXCHANGE });

    // Two tabs of one browser draw different pauses; the one that draws the shorter reloads first.
    vi.spyOn(Math, 'random').mockReturnValue(0.4);
    expect(await checkSession()).toEqual({ status: 'serverOlder' });
    await elapse(3_999);
    expect(reload).not.toHaveBeenCalled();
    await elapse(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('a pause drawn near the top still ends within the ten seconds', async () => {
    useClock();
    const reload = stubPageReload();
    vi.spyOn(Math, 'random').mockReturnValue(0.95);

    expect(reloadForOlderServer()).toBe(true);
    await elapse(9_499);
    expect(reload).not.toHaveBeenCalled();
    await elapse(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('a second caller during the pause starts nothing: still exactly one reload per tab', async () => {
    useClock();
    const reload = stubPageReload();

    expect(reloadForOlderServer()).toBe(true);
    // The guard is set before the pause, not after it.
    expect(reloadForOlderServer()).toBe(false);
    await elapse(JITTER_MS);

    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('in the middle of work a 401 runs the same sequence, and its 404 is not the end of the session', async () => {
    useClock();
    const reload = stubPageReload();
    const http = mockHttp({
      'GET /objects': unauthorized,
      'GET /auth/me': unauthorized,
      'POST /auth/session': OLD_SERVER_EXCHANGE,
    });
    startSession(USER.id);
    let expired = 0;
    onExpired(() => {
      expired += 1;
    });

    await expect(apiFetch('/objects')).rejects.toMatchObject({ status: 401 });
    await elapse(JITTER_MS);

    expect(reload).toHaveBeenCalledTimes(1);
    // The page is going away; ending the session first would flash the login form for nothing.
    expect(expired).toBe(0);
    expect(http.countOf('POST /auth/session')).toBe(1);
  });

  it('a 401 right after a successful sign-in is the same signal: one reload', async () => {
    useClock();
    const reload = stubPageReload();
    mockHttp({
      'POST /auth/login': () => json(loginResponse(USER)),
      // The old server issued no cookie the new client could use: `/auth/me` without
      // `Authorization` is a 401.
      'GET /auth/me': unauthorized,
    });

    await expect(authApi.login({ email: USER.email, password: 'pass' })).rejects.toMatchObject({
      status: 401,
    });
    await elapse(JITTER_MS);
    expect(reload).toHaveBeenCalledTimes(1);

    // The same refusal after the reload ends in an error the person can read, not in a loop.
    await expect(authApi.login({ email: USER.email, password: 'pass' })).rejects.toMatchObject({
      status: 401,
    });
    await elapse(JITTER_MS);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('a wrong password is a 401 of the sign-in itself, not of the confirmation: no reload', async () => {
    useClock();
    const reload = stubPageReload();
    mockHttp({
      'POST /auth/login': () => apiError(401, { code: 'invalid_credentials', message: 'Неверно' }),
    });

    await expect(authApi.login({ email: USER.email, password: 'bad' })).rejects.toMatchObject({
      status: 401,
    });
    await elapse(JITTER_MS);

    expect(reload).not.toHaveBeenCalled();
  });

  it('a server that answered as a current one re-arms the guard for the next rollback', async () => {
    useClock();
    const reload = stubPageReload();
    mockHttp({ 'GET /auth/me': unauthorized, 'POST /auth/session': OLD_SERVER_EXCHANGE });
    const first = renderWithSession(<Who />);
    await elapse(JITTER_MS);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(sessionStorage.length).toBe(1);

    // A later visit meets a current server: the flag of the earlier episode must not outlive it.
    first.unmount();
    resetAuthBootstrap();
    mockHttp({ ...signedInRoutes(USER), 'POST /auth/session': noSession });
    renderWithSession(<Who />);
    await elapse(0);
    expect(screen.getByText('a@example.test')).toBeTruthy();
    expect(sessionStorage.length).toBe(0);
  });
});
