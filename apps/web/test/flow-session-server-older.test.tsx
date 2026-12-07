import { describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import { apiFetch, onExpired, startSession } from '@shared/api';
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
 */

const USER = authUser({ id: 'user-a', email: 'a@example.test' });
const OLD_SERVER_EXCHANGE = () =>
  apiError(404, { code: 'not_found', message: 'Route POST:/api/v1/auth/session not found' });

function Who() {
  const { user, status } = useAuth();
  return <div>{status === 'authenticated' ? user!.email : `сессия: ${status}`}</div>;
}

describe('an exchange 404 means the server is older than this client', () => {
  it('a loaded tab opens against the old server: exactly one reload, not a loop', async () => {
    const reload = stubPageReload();
    mockHttp({ 'GET /auth/me': unauthorized, 'POST /auth/session': OLD_SERVER_EXCHANGE });

    const first = renderWithSession(<Who />);
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    await screen.findByText('сессия: unauthenticated');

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
    await screen.findByText('сессия: unauthenticated');
    expect(http.countOf('POST /auth/session')).toBe(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('in the middle of work a 401 runs the same sequence, and its 404 is not the end of the session', async () => {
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

    expect(reload).toHaveBeenCalledTimes(1);
    // The page is going away; ending the session first would flash the login form for nothing.
    expect(expired).toBe(0);
    expect(http.countOf('POST /auth/session')).toBe(1);
  });

  it('a 401 right after a successful sign-in is the same signal: one reload', async () => {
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
    expect(reload).toHaveBeenCalledTimes(1);

    // The same refusal after the reload ends in an error the person can read, not in a loop.
    await expect(authApi.login({ email: USER.email, password: 'pass' })).rejects.toMatchObject({
      status: 401,
    });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('a wrong password is a 401 of the sign-in itself, not of the confirmation: no reload', async () => {
    const reload = stubPageReload();
    mockHttp({
      'POST /auth/login': () => apiError(401, { code: 'invalid_credentials', message: 'Неверно' }),
    });

    await expect(authApi.login({ email: USER.email, password: 'bad' })).rejects.toMatchObject({
      status: 401,
    });

    expect(reload).not.toHaveBeenCalled();
  });

  it('a server that answered as a current one re-arms the guard for the next rollback', async () => {
    const reload = stubPageReload();
    mockHttp({ 'GET /auth/me': unauthorized, 'POST /auth/session': OLD_SERVER_EXCHANGE });
    const first = renderWithSession(<Who />);
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(sessionStorage.length).toBe(1);

    // A later visit meets a current server: the flag of the earlier episode must not outlive it.
    first.unmount();
    resetAuthBootstrap();
    mockHttp({ ...signedInRoutes(USER), 'POST /auth/session': noSession });
    renderWithSession(<Who />);
    await screen.findByText('a@example.test');
    expect(sessionStorage.length).toBe(0);
  });
});
