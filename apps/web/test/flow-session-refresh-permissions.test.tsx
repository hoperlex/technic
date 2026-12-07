import { describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import type { QueryClient } from '@tanstack/react-query';
import type { AuthUser, Permission } from '@technic/contracts';
import { useAuth } from '@entities/session';
import { apiFetch } from '../src/shared/api';

import { json, mockHttp } from './http';
import { createTestQueryClient, renderWithSession } from './render';
import { authUser } from './factories/auth';
import { unauthorized } from './session-routes';

/**
 * The session check changes the access on screen, not only the session.
 *
 * The server computes the rights (ADR 0106, stage 2), and the check after a 401 is where it reports
 * them in the middle of work: an administrator rebuilt the grant, `authVersion` grew, the next
 * request met a 401 — and the `/auth/me` that answers it carries another set. While the portal took
 * nothing from that answer but the verdict, the server began to answer the new way while the menu
 * and the buttons stayed as they were until a reload: the person either saw a section they were no
 * longer let into or did not see one just opened.
 *
 * What is checked is the change without a reload: the answer to the check is applied whole.
 */

const OBJECT_A = '11111111-1111-1111-1111-111111111111';

const withGranted = (user: AuthUser, ...extra: Permission[]): AuthUser => ({
  ...user,
  permissions: [...user.permissions, ...extra],
});

const withRevoked = (user: AuthUser, ...gone: Permission[]): AuthUser => ({
  ...user,
  permissions: user.permissions.filter((p) => !gone.includes(p)),
});

/**
 * A screen that shows its own right and can go to the network. The request is an ordinary one, not
 * about access: the check happens in the middle of work, not because somebody wanted to know the
 * rights.
 */
function AccessProbe() {
  const { user, can } = useAuth();
  return (
    <div>
      <div data-testid="who">{user?.email ?? 'никто'}</div>
      <div data-testid="directories">{can('directories.write') ? 'есть' : 'нет'}</div>
      <button type="button" onClick={() => void apiFetch('/objects').catch(() => {})}>
        обновить список
      </button>
    </div>
  );
}

/**
 * The tab opens signed in as `before`, and the next `/auth/me` answers `after`. The first one is the
 * bootstrap of the tab, so it is the second that swaps the account.
 */
function mountWith(before: AuthUser, after: AuthUser, queryClient?: QueryClient) {
  let asked = 0;
  let objectCalls = 0;
  const http = mockHttp({
    'GET /auth/me': () => {
      asked += 1;
      return json(asked === 1 ? before : after);
    },
    // The first request meets a 401 — the server already counts by the new set; after the check the
    // same request goes through.
    'GET /objects': () => {
      objectCalls += 1;
      return objectCalls === 1
        ? unauthorized()
        : json({ items: [], total: 0, page: 1, pageSize: 100 });
    },
  });
  renderWithSession(<AccessProbe />, { queryClient });
  return http;
}

describe('the account from the session check reaches the interface', () => {
  it('выданное набором право открывает раздел без перезагрузки страницы', async () => {
    const before = authUser({
      role: 'shtab',
      email: 'shtab@example.test',
      constructionObjectIds: [OBJECT_A],
    });
    const http = mountWith(before, withGranted(before, 'directories.write'));

    await screen.findByText('shtab@example.test');
    expect(screen.getByTestId('directories').textContent).toBe('нет');

    screen.getByText('обновить список').click();

    // First the check itself, then the screen: a failure then names its half — the network round
    // or the account reaching the screen.
    await waitFor(() => expect(http.countOf('GET /auth/me')).toBe(2));
    await waitFor(() => expect(screen.getByTestId('directories').textContent).toBe('есть'));
    // No reload and no sign-in: the access changed by the very answer that confirmed the session.
    expect(http.countOf('POST /auth/session')).toBe(0);
    // The request that met the 401 went through all the same: the check does not replace the
    // person's work.
    expect(http.countOf('GET /objects')).toBe(2);
  });

  it('снятое право закрывает раздел так же — учётка та же, роль прежняя', async () => {
    const before = authUser();
    const after = withRevoked(before, 'directories.write');
    // Роль не менялась: сервер отдал другой набор, а не другую должность.
    expect(after.role).toBe(before.role);
    const http = mountWith(before, after);

    await screen.findByText('dispatcher@example.test');
    expect(screen.getByTestId('directories').textContent).toBe('есть');

    screen.getByText('обновить список').click();

    await waitFor(() => expect(http.countOf('GET /auth/me')).toBe(2));
    await waitFor(() => expect(screen.getByTestId('directories').textContent).toBe('нет'));
  });

  it('a check that arrives before the signed-in session is rendered is not lost', async () => {
    /*
     * The race behind the flaky full runs, pinned without timing. The bootstrap hands the account
     * to React, and React renders it and re-runs effects later — on a loaded machine it yields
     * between the commit and the effects. A 401 check completing in that gap used to meet the
     * subscription made while the tab was signed out and drop the account it carried, for good.
     * `act` holds React's work for the whole round here, so the check always lands in the gap.
     */
    const before = authUser();
    const after = withRevoked(before, 'directories.write');
    const queryClient = createTestQueryClient();
    // The provider drops the cache in the same synchronous step that hands the bootstrapped account
    // to React, so the marker vanishing is the moment the session is adopted but not yet rendered.
    queryClient.setQueryData(['adoption-marker'], true);
    const http = mountWith(before, after, queryClient);

    await act(async () => {
      await vi.waitFor(() => expect(queryClient.getQueryData(['adoption-marker'])).toBeUndefined());
      await apiFetch('/objects');
    });

    expect(http.countOf('GET /auth/me')).toBe(2);
    expect(screen.getByTestId('who').textContent).toBe('dispatcher@example.test');
    expect(screen.getByTestId('directories').textContent).toBe('нет');
  });
});
