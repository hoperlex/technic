import { describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import type { AuthUser, Permission } from '@technic/contracts';
import { apiFetch, clear as clearSession, startSession } from '@shared/api';
import { useAuth } from '@entities/session';
import { apiError, json, mockHttp, type MockResponse } from './http';
import { renderWithSession } from './render';
import { authUser } from './factories/auth';
import { signInTab, stubPageReload } from './session-routes';

/**
 * `X-Auth-Changed: 1` (ADR 0261, decision 7): the server tells the tab, on any answer, that the
 * rights of its account changed since the tab was last told. The tab re-reads `/auth/me` — once,
 * however many answers carried the signal — and the account reaches the screen without a reload.
 *
 * The rights are always fresh on the server; the header only lets the tab learn it without waiting
 * for a 401. Without it the menu and the buttons stay as they were until a reload: the person sees a
 * section they are no longer let into, or does not see one just opened.
 */

const BEFORE = authUser({ id: 'user-a', email: 'a@example.test' });
const WITHOUT_DIRECTORIES: AuthUser = {
  ...BEFORE,
  permissions: BEFORE.permissions.filter((p): p is Permission => p !== 'directories.write'),
};
const SIGNAL = { 'X-Auth-Changed': '1' };
const ok = (headers?: Record<string, string>): MockResponse => ({
  ...json({ items: [], total: 0, page: 1, pageSize: 100 }),
  headers,
});

/** Settle past the pause that gathers a burst of answers into one re-read. */
const pastDebounce = () => new Promise((resolve) => setTimeout(resolve, 450));

function Probe() {
  const { user, can } = useAuth();
  return (
    <div>
      <div data-testid="who">{user?.email ?? 'никто'}</div>
      <div data-testid="directories">{can('directories.write') ? 'есть' : 'нет'}</div>
    </div>
  );
}

describe('the rights-changed signal', () => {
  it('re-reads /auth/me once for a burst of answers and applies the account without a reload', async () => {
    expect(BEFORE.permissions).toContain('directories.write');
    let asked = 0;
    const http = mockHttp({
      'GET /auth/me': () => json(++asked === 1 ? BEFORE : WITHOUT_DIRECTORIES),
      'GET /objects': () => ok(SIGNAL),
    });
    renderWithSession(<Probe />);
    await screen.findByText('a@example.test');
    expect(screen.getByTestId('directories').textContent).toBe('есть');

    // A page load fires many requests at once, and each answer carries the signal.
    await Promise.all([apiFetch('/objects'), apiFetch('/objects'), apiFetch('/objects')]);

    await waitFor(() => expect(screen.getByTestId('directories').textContent).toBe('нет'));
    await pastDebounce();
    expect(http.countOf('GET /auth/me')).toBe(2);
    // The re-read is the portal's own, not a person's action.
    expect(http.lastCall('GET /auth/me')!.headers.get('x-background')).toBe('1');
    expect(http.lastCall('GET /auth/me')!.headers.has('x-expected-user')).toBe(false);
  });

  it('an error answer carries it as well', async () => {
    const http = mockHttp({
      'GET /auth/me': () => json(BEFORE),
      'GET /objects': () => ({
        ...apiError(409, { code: 'conflict', message: 'Версия устарела' }),
        headers: SIGNAL,
      }),
    });
    renderWithSession(<Probe />);
    await screen.findByText('a@example.test');

    await expect(apiFetch('/objects')).rejects.toMatchObject({ status: 409 });

    await waitFor(() => expect(http.countOf('GET /auth/me')).toBe(2));
  });

  it('no signal, no re-read', async () => {
    const http = mockHttp({ 'GET /auth/me': () => json(BEFORE), 'GET /objects': () => ok() });
    renderWithSession(<Probe />);
    await screen.findByText('a@example.test');

    await apiFetch('/objects');
    await pastDebounce();

    expect(http.countOf('GET /auth/me')).toBe(1);
  });

  it('a tab with no account has nothing to refresh', async () => {
    const http = mockHttp({ 'GET /objects': () => ok(SIGNAL) });

    await apiFetch('/objects');
    await pastDebounce();

    expect(http.countOf('GET /auth/me')).toBe(0);
  });

  it('the account of a stale re-read is not published to the next user', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const http = mockHttp({
      'GET /objects': () => ok(SIGNAL),
      'GET /auth/me': async () => {
        await held;
        return json(BEFORE);
      },
    });
    const seen = signInTab(BEFORE);

    await apiFetch('/objects');
    await waitFor(() => expect(http.countOf('GET /auth/me')).toBe(1));
    clearSession();
    startSession('user-b');
    release();
    await pastDebounce();

    expect(seen.published).toEqual([]);
  });

  it('another account in this browser: the tab reloads instead of showing the new one in the old shell', async () => {
    const reload = stubPageReload();
    mockHttp({
      'GET /objects': () => ok(SIGNAL),
      'GET /auth/me': () => json(authUser({ id: 'user-b', email: 'b@example.test' })),
    });
    const seen = signInTab(BEFORE);

    await apiFetch('/objects');

    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(seen.published).toEqual([]);
  });
});
