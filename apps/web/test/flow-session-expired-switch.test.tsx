import { describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import { useQuery } from '@tanstack/react-query';
import { useAuth } from '@entities/session';

import { json, mockHttp } from './http';
import { renderWithSession } from './render';
import { authUser, loginResponse } from './factories/auth';
import { noSession, unauthorized } from './session-routes';
import { list } from './factories/common';
import { objectDto } from './factories/waste';
import { objectsApi } from '@entities/object';

/**
 * Сессия кончилась сама — и следом вошёл другой человек.
 *
 * Отличие от обычного выхода принципиальное: при истечении портал обнуляет пользователя сам, и
 * сравнивать вход следующего было бы не с чем, если бы владельца кэша хранил только React.
 * Поэтому здесь проверяется именно та ветка, где выхода не было: перепроверка сессии не нашла
 * сессии, а данные предыдущего остались бы в кэше до самого протухания.
 */

const FIRST = authUser({ id: 'user-a', email: 'a@example.test' });
const SECOND = authUser({ id: 'user-b', email: 'b@example.test', lastName: 'Второв' });

function ObjectsProbe() {
  const { user, status, login } = useAuth();
  const { data, refetch } = useQuery({
    queryKey: ['objects', 'for-select'],
    queryFn: () => objectsApi.list({ page: 1, pageSize: 500 }),
    enabled: !!user,
    staleTime: 10 * 60 * 1000,
  });
  return (
    <div>
      <div data-testid="who">{user?.email ?? 'никто'}</div>
      <div data-testid="status">{status}</div>
      <div data-testid="objects">{(data?.items ?? []).map((o) => o.name).join(', ')}</div>
      <button type="button" onClick={() => void refetch()}>
        обновить список
      </button>
      <button type="button" onClick={() => void login(SECOND.email, 'pass')}>
        войти вторым
      </button>
    </div>
  );
}

describe('истечение сессии и вход другой учётки', () => {
  it('после протухшего refresh данные предыдущего пользователя не достаются следующему', async () => {
    const http = mockHttp({
      'GET /auth/me': () => json(FIRST),
      'POST /auth/login': () => json(loginResponse(SECOND)),
      'GET /objects': () => json(list([objectDto({ id: 'obj-a', name: 'Объект первого' })])),
    });

    renderWithSession(<ObjectsProbe />);
    await screen.findByText('a@example.test');
    await waitFor(() => expect(screen.getByTestId('objects').textContent).toBe('Объект первого'));

    /*
     * The session ends in the middle of work: the server answers 401, and the re-check finds no
     * session — the cookie expired or was revoked, and there is nothing to exchange. The portal
     * sends the person to the login form itself; there was no sign-out as an action.
     */
    http.use({
      'GET /objects': unauthorized,
      'GET /auth/me': unauthorized,
      'POST /auth/session': noSession,
    });
    screen.getByText('обновить список').click();

    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('unauthenticated'));
    expect(screen.getByTestId('objects').textContent).toBe('');

    // Another person sits down at the same computer and signs in with their own account.
    http.use({
      'GET /objects': () => json(list([objectDto({ id: 'obj-b', name: 'Объект второго' })])),
      'GET /auth/me': () => json(SECOND),
    });
    screen.getByText('войти вторым').click();

    await screen.findByText('b@example.test');
    await waitFor(() => expect(screen.getByTestId('objects').textContent).toBe('Объект второго'));
    // Именно здесь ломалось прежнее сравнение «с текущим пользователем»: к моменту входа он уже
    // был пуст, кэш первого признавался своим и второму показывались чужие объекты.
    expect(screen.getByTestId('objects').textContent).not.toContain('первого');
  });
});
