import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import type { AuthUser, Permission } from '@technic/contracts';
import { announceAccount } from '@shared/api';
import { authApi, useAuth } from '@entities/session';
import { apiError, json, mockHttp } from './http';
import { renderWithSession } from './render';
import { authUser, loginResponse } from './factories/auth';
import { noSession, stubPageReload, unauthorized } from './session-routes';

/**
 * Whose session is this tab using (ADR 0261, decision 9). All tabs of a browser share the session
 * and CSRF cookies, so a tab still showing account A, after another tab has signed in as B, would
 * send every request as B — reading B's data under A's name and writing as B, with nothing on the
 * server to tell the two apart by cookie. The tab has to learn of it, two ways: an announcement from
 * the tab that changed hands, and a look at `/auth/me` when a tab comes back to the screen.
 */

const USER_A = authUser({ id: 'user-a', email: 'a@example.test' });
const USER_B = authUser({ id: 'user-b', email: 'b@example.test' });
const CHANNEL = 'technic-session';
const STORAGE_KEY = 'technic.session-account';

function Probe() {
  const { user, status, can } = useAuth();
  return (
    <div>
      <div>{status === 'authenticated' ? user!.email : `сессия: ${status}`}</div>
      <div data-testid="directories">{can('directories.write') ? 'есть' : 'нет'}</div>
    </div>
  );
}

/** The tab opens signed in as `user`. */
async function openSignedIn(user: AuthUser = USER_A) {
  const http = mockHttp({ 'GET /auth/me': () => json(user) });
  renderWithSession(<Probe />);
  await screen.findByText(user.email);
  return http;
}

/** A second tab of the same browser: another instance of the channel, which hears the first. */
function otherTab() {
  const channel = new BroadcastChannel(CHANNEL);
  const heard: unknown[] = [];
  channel.addEventListener('message', (event) => heard.push(event.data));
  return { channel, heard };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  // The look reads the visibility of the document; a test that pinned it must not hand it on.
  delete (document as { visibilityState?: unknown }).visibilityState;
});

describe('announcements from the other tabs', () => {
  it('another account signed in: the tab reloads and starts over under it', async () => {
    const reload = stubPageReload();
    await openSignedIn(USER_A);
    const { channel } = otherTab();

    channel.postMessage({ userId: USER_B.id });

    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    channel.close();
  });

  it('a tab out of sight is reloaded when it comes back, not while nobody looks at it', async () => {
    const reload = stubPageReload();
    await openSignedIn(USER_A);
    const { channel } = otherTab();
    let visibility = 'hidden';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    });

    channel.postMessage({ userId: USER_B.id });
    await new Promise((resolve) => setTimeout(resolve, 50));
    // An unsaved draft in a hidden tab is not thrown away; the server refuses its requests meanwhile.
    expect(reload).not.toHaveBeenCalled();

    visibility = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    expect(reload).toHaveBeenCalledTimes(1);

    // Once: the mark is spent.
    document.dispatchEvent(new Event('visibilitychange'));
    expect(reload).toHaveBeenCalledTimes(1);
    channel.close();
  });

  it('a hidden tab that hears its own account again has nothing to reload for', async () => {
    const reload = stubPageReload();
    await openSignedIn(USER_A);
    const { channel } = otherTab();
    let visibility = 'hidden';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    });

    channel.postMessage({ userId: USER_A.id });
    await new Promise((resolve) => setTimeout(resolve, 50));
    visibility = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));

    expect(reload).not.toHaveBeenCalled();
    channel.close();
  });

  it('a sign-out elsewhere ends the session here, as a sign-out here would', async () => {
    const reload = stubPageReload();
    await openSignedIn(USER_A);
    const { channel } = otherTab();

    channel.postMessage({ userId: null });

    await screen.findByText('сессия: unauthenticated');
    expect(reload).not.toHaveBeenCalled();
    channel.close();
  });

  it('the same account (a password change, a repeated sign-in) costs the tab nothing', async () => {
    const reload = stubPageReload();
    await openSignedIn(USER_A);
    const { channel } = otherTab();

    channel.postMessage({ userId: USER_A.id });
    channel.postMessage({ userId: USER_B.id });

    // The announcements arrive in order; once the second has been acted on, the first has been too.
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(screen.getByText('a@example.test')).toBeTruthy();
    channel.close();
  });

  it('what is not an announcement is ignored', async () => {
    const reload = stubPageReload();
    await openSignedIn(USER_A);
    const { channel } = otherTab();

    channel.postMessage('user-b');
    channel.postMessage({ other: 1 });
    channel.postMessage({ userId: 7 });
    channel.postMessage({ userId: '' });
    channel.postMessage({ userId: null });

    // The last one is a real sign-out: when it has been acted on, the garbage before it was read.
    await screen.findByText('сессия: unauthenticated');
    expect(reload).not.toHaveBeenCalled();
    channel.close();
  });

  it('a tab that holds no account has nothing to protect', async () => {
    const reload = stubPageReload();
    mockHttp({ 'GET /auth/me': unauthorized, 'POST /auth/session': noSession });
    renderWithSession(<Probe />);
    await screen.findByText('сессия: unauthenticated');
    const { channel } = otherTab();

    channel.postMessage({ userId: USER_B.id });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(reload).not.toHaveBeenCalled();
    channel.close();
  });
});

describe('what a tab announces', () => {
  it('a sign-in names the account the browser now holds', async () => {
    const { channel, heard } = otherTab();
    mockHttp({
      'POST /auth/login': () => json(loginResponse(USER_B)),
      'GET /auth/me': () => json(USER_B),
    });

    await authApi.login({ email: USER_B.email, password: 'pass' });

    await waitFor(() => expect(heard).toEqual([{ userId: USER_B.id }]));
    channel.close();
  });

  it('a sign-out says nobody, but only once the server has ended the session', async () => {
    const { channel, heard } = otherTab();
    const http = mockHttp({ 'POST /auth/logout': () => json({ ok: true }) });

    await authApi.logout();
    await waitFor(() => expect(heard).toEqual([{ userId: null }]));

    // A sign-out the server did not take must not end the sessions of the other tabs: the cookie is
    // still good there.
    http.use({ 'POST /auth/logout': () => apiError(500, { code: 'error', message: 'сбой' }) });
    await expect(authApi.logout()).rejects.toMatchObject({ status: 500 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(heard).toHaveLength(1);
    channel.close();
  });

  it('a password change names the same account: the cookies were replaced under every tab', async () => {
    const { channel, heard } = otherTab();
    mockHttp({ 'POST /auth/change-password': () => json(loginResponse(USER_A)) });

    await authApi.changePassword({ currentPassword: 'old', newPassword: 'new-secret-1' });

    await waitFor(() => expect(heard).toEqual([{ userId: USER_A.id }]));
    channel.close();
  });

  it('the tab does not hear its own announcement', async () => {
    const reload = stubPageReload();
    await openSignedIn(USER_A);

    // One channel per tab, shared by the sender and the listener: a second instance in the same
    // document would hear the first and end the tab's own session on its own sign-out.
    announceAccount(USER_B.id);
    announceAccount(null);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(reload).not.toHaveBeenCalled();
    expect(screen.getByText('a@example.test')).toBeTruthy();
  });
});

describe('a browser without BroadcastChannel: the storage event', () => {
  const storageEvent = (value: string | null, key = STORAGE_KEY) =>
    window.dispatchEvent(new StorageEvent('storage', { key, newValue: value }));

  it('acts on an announcement of another account', async () => {
    vi.stubGlobal('BroadcastChannel', undefined);
    const reload = stubPageReload();
    await openSignedIn(USER_A);

    storageEvent(JSON.stringify({ userId: USER_B.id, nonce: 1 }));

    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('ends the session on a sign-out, ignores other keys, removals and garbage', async () => {
    vi.stubGlobal('BroadcastChannel', undefined);
    const reload = stubPageReload();
    await openSignedIn(USER_A);

    storageEvent(JSON.stringify({ userId: USER_B.id }), 'some-other-key');
    storageEvent(null);
    storageEvent('not json');
    expect(reload).not.toHaveBeenCalled();
    expect(screen.getByText('a@example.test')).toBeTruthy();

    storageEvent(JSON.stringify({ userId: null, nonce: 2 }));
    await screen.findByText('сессия: unauthenticated');
  });

  it('writes every announcement as a NEW value, because an unchanged one fires no event', () => {
    vi.stubGlobal('BroadcastChannel', undefined);

    announceAccount(null);
    const first = localStorage.getItem(STORAGE_KEY);
    announceAccount(null);
    const second = localStorage.getItem(STORAGE_KEY);

    expect(JSON.parse(first!)).toMatchObject({ userId: null });
    expect(second).not.toBe(first);
  });
});

describe('a look at the tab that comes back to the screen', () => {
  /** The visibility of the document is read by the look; jsdom has no way to change it by itself. */
  function setVisibility(state: 'visible' | 'hidden') {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    document.dispatchEvent(new Event('visibilitychange'));
  }
  /** The clock is faked for `Date` only: the network and the timers of the test stay real. */
  const useClock = () => vi.useFakeTimers({ toFake: ['Date'] });
  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

  it('reads /auth/me in the background, at most once in thirty seconds', async () => {
    useClock();
    const http = await openSignedIn(USER_A);
    expect(http.countOf('GET /auth/me')).toBe(1);

    // Just after the bootstrap, which was the first look.
    setVisibility('visible');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(http.countOf('GET /auth/me')).toBe(1);

    later(31_000);
    setVisibility('visible');
    await waitFor(() => expect(http.countOf('GET /auth/me')).toBe(2));
    // Not a person's action: the tab was merely looked at. And it makes no claim about whose it is —
    // asking who is signed in is how a tab finds out that it is wrong.
    expect(http.calls[1]!.headers.get('X-Background')).toBe('1');
    expect(http.calls[1]!.headers.has('X-Expected-User')).toBe(false);

    // Within the next thirty seconds, however many times the person switches windows.
    later(5_000);
    setVisibility('visible');
    setVisibility('visible');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(http.countOf('GET /auth/me')).toBe(2);

    later(30_000);
    setVisibility('visible');
    await waitFor(() => expect(http.countOf('GET /auth/me')).toBe(3));
  });

  it('asks nothing of a tab that goes out of sight', async () => {
    useClock();
    const http = await openSignedIn(USER_A);

    later(60_000);
    setVisibility('hidden');
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(http.countOf('GET /auth/me')).toBe(1);
  });

  it('another account in the browser: the tab reloads', async () => {
    useClock();
    const reload = stubPageReload();
    const http = await openSignedIn(USER_A);
    http.use({ 'GET /auth/me': () => json(USER_B) });

    later(31_000);
    setVisibility('visible');

    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  it('no session any more: the session ends by the rules of the re-check (the exchange first)', async () => {
    useClock();
    const http = await openSignedIn(USER_A);
    http.use({ 'GET /auth/me': unauthorized, 'POST /auth/session': noSession });

    later(31_000);
    setVisibility('visible');

    await screen.findByText('сессия: unauthenticated');
    expect(http.countOf('POST /auth/session')).toBe(1);
  });

  it('a server that cannot answer ends nothing', async () => {
    useClock();
    const http = await openSignedIn(USER_A);
    http.use({
      'GET /auth/me': () => apiError(503, { code: 'db_unavailable', message: 'нет базы' }),
    });

    later(31_000);
    setVisibility('visible');
    await waitFor(() => expect(http.countOf('GET /auth/me')).toBe(2));
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(screen.getByText('a@example.test')).toBeTruthy();
  });

  it('the same account with changed rights reaches the screen', async () => {
    useClock();
    const http = await openSignedIn(USER_A);
    expect(screen.getByTestId('directories').textContent).toBe('есть');
    const lessRights: AuthUser = {
      ...USER_A,
      permissions: USER_A.permissions.filter((p): p is Permission => p !== 'directories.write'),
    };
    http.use({ 'GET /auth/me': () => json(lessRights) });

    later(31_000);
    setVisibility('visible');

    await waitFor(() => expect(screen.getByTestId('directories').textContent).toBe('нет'));
  });
});
