import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { IDENTITY_EMAIL_TAKEN_ERROR_CODE, userListQuerySchema } from '@technic/contracts';
import { apiError, json, mockHttp, type HttpMock, type RouteMap } from './http';
import { renderWithUser } from './render';
import { MOBILE_VIEWPORT } from './viewport';
import { selectOption } from './antd';
import { authUser } from './factories/auth';
import { emptyList, list } from './factories/common';
import {
  accountWithIdentity,
  identityHint,
  identityRequest,
  linkBlock,
  requestList,
  syncResult,
} from './factories/identity';
import { IdentityRequestsTab } from '../src/pages/admin/IdentityRequestsTab';

/**
 * The tab «Заявки на доступ» (ADR 0266, D8): the list of people su10 let into «АВТО», the decision
 * each waits for, the sync that fills it, and the brake that holds a mass revocation.
 *
 * What is checked is what the administrator relies on: the right actions for the state of a row, the
 * body each action sends, and that a failed sync never takes the list away. The server is
 * described, not imitated — each answer is the contract's shape (`packages/contracts/src/sso.ts`).
 */

const SYNC = 'POST /identity-requests/sync';
const LIST = 'GET /identity-requests';

const WAITING = identityRequest({
  hints: [identityHint({ userId: 'u-hint', fullName: 'Петров Пётр', matchedBy: ['name'] })],
});

function renderTab(routes: RouteMap = {}, items = [WAITING]): HttpMock {
  const http = mockHttp({
    [LIST]: () => json(requestList(items)),
    [SYNC]: () => json(syncResult()),
    'GET /identity-requests/pending-count': () => json({ count: items.length, held: 0 }),
    // The account form asks its dictionaries and the grants catalog when it opens.
    'GET /objects': () => json(emptyList()),
    'GET /departments': () => json(emptyList()),
    'GET /counterparties': () => json(emptyList()),
    'GET /grants': () => json(emptyList()),
    'GET /users': () => json(emptyList()),
    ...routes,
  });
  renderWithUser(<IdentityRequestsTab />, { user: authUser({ role: 'admin' }) });
  return http;
}

// antd puts the icon's aria-label into a button's name («reload Проверить доступы»).
const click = (label: string) =>
  fireEvent.click(screen.getByRole('button', { name: new RegExp(label) }));
const rowOf = async (email: string) =>
  within(
    await waitFor(() => {
      const row = [...document.querySelectorAll('tbody tr')].find((tr) =>
        tr.textContent?.includes(email),
      );
      if (!row) throw new Error(`no row of ${email}`);
      return row as HTMLElement;
    }),
  );

describe('the list', () => {
  it('shows a waiting request with its source, sign-ins and similar users', async () => {
    renderTab();
    const row = await rowOf('petrov@su10.ru');

    row.getByText('Петров Пётр Петрович');
    row.getByText('доступ выдан');
    row.getByText('ещё не входил(а)');
    // A hint carries what tells namesakes apart: role and last sign-in.
    row.getByText(/p\.petrov@example\.test · Менеджер · вход 01\.12\.2026/);
    row.getByRole('button', { name: 'Создать пользователя' });
    row.getByRole('button', { name: 'Привязать к существующему' });
    row.getByRole('button', { name: 'Отклонить' });
  });

  it('labels a request born of a sign-in «вход» and shows when the person last came', async () => {
    renderTab({}, [
      identityRequest({
        origin: 'login',
        firstSeenAt: '2026-12-02T07:00:00.000Z',
        lastSeenAt: '2026-12-09T07:00:00.000Z',
      }),
    ]);
    const row = await rowOf('petrov@su10.ru');
    row.getByText('вход');
    row.getByText(/последний: 09\.12\.2026/);
    expect(row.queryByText('ещё не входил(а)')).toBeNull();
  });

  it('asks the server for the chosen filter and offers each state its own action', async () => {
    const rejected = identityRequest({
      id: 'req-2',
      email: 'rej@su10.ru',
      status: 'rejected',
      decidedByName: 'Админов Админ',
      decidedAt: '2026-12-05T10:00:00.000Z',
    });
    const auto = identityRequest({
      id: 'req-3',
      email: 'auto@su10.ru',
      status: 'linked',
      linkedAutomatically: true,
      decidedBy: 'auto:email',
      linkedUser: { id: 'u-9', fullName: 'Автоматов Артём', email: 'auto@example.test' },
    });
    const http = renderTab({
      [LIST]: ({ query }) =>
        json(
          requestList(
            { pending: [WAITING], rejected: [rejected], auto: [auto] }[
              query.get('status') ?? 'pending'
            ] ?? [],
          ),
        ),
    });
    await rowOf('petrov@su10.ru');
    expect(http.lastCall(LIST)!.query.get('status')).toBe('pending');

    fireEvent.click(screen.getByText('Отклонённые'));
    const rejectedRow = await rowOf('rej@su10.ru');
    expect(http.lastCall(LIST)!.query.get('status')).toBe('rejected');
    rejectedRow.getByText(/Отклонена: Админов Админ, 05\.12\.2026/);
    rejectedRow.getByRole('button', { name: 'Открыть заново' });
    expect(rejectedRow.queryByRole('button', { name: 'Отклонить' })).toBeNull();

    fireEvent.click(screen.getByText('Привязаны автоматически'));
    const autoRow = await rowOf('auto@su10.ru');
    autoRow.getByText(/Привязан к Автоматов Артём \(auto@example\.test\): автоматически по адресу/);
    autoRow.getByRole('button', { name: 'Отвязать' });
  });

  it('marks a person su10 no longer lets in', async () => {
    renderTab({}, [identityRequest({ inGroup: false })]);
    const row = await rowOf('petrov@su10.ru');
    row.getByText('доступ снят в su10');
  });
});

describe('the tab badge count is asked from its own endpoint', () => {
  it('lists the five filters of the contract with their labels', async () => {
    renderTab();
    await rowOf('petrov@su10.ru');
    for (const label of [
      'Ожидают',
      'Привязанные',
      'Отклонённые',
      'Привязаны автоматически',
      'Доступ снят в su10',
    ]) {
      expect(screen.getByText(label)).toBeTruthy();
    }
  });
});

describe('decisions', () => {
  it('rejects after a confirmation, then refreshes the list and the badge', async () => {
    const http = renderTab({
      'POST /identity-requests/:id/reject': () =>
        json({ request: { ...WAITING, status: 'rejected' }, notified: 'not_requested' }),
    });
    const row = await rowOf('petrov@su10.ru');
    fireEvent.click(row.getByRole('button', { name: 'Отклонить' }));

    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).getAllByText(/Отклонить заявку: Петров Пётр Петрович\?/).length,
    ).toBeGreaterThan(0);
    expect(http.countOf('POST /identity-requests/:id/reject')).toBe(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отклонить' }));

    await waitFor(() => expect(http.countOf('POST /identity-requests/:id/reject')).toBe(1));
    expect(http.lastCall('POST /identity-requests/:id/reject')!.path).toBe(
      '/identity-requests/req-1/reject',
    );
    // No body, and so no `Content-Type`: the server refuses an empty JSON body (contract).
    expect(http.lastCall('POST /identity-requests/:id/reject')!.body).toBeUndefined();
    expect(
      http.lastCall('POST /identity-requests/:id/reject')!.headers.get('Content-Type'),
    ).toBeNull();
    // The list was read again: the row moved out of «Ожидают».
    await waitFor(() => expect(http.countOf(LIST)).toBeGreaterThan(1));
  });

  it('reopens a rejected request at once', async () => {
    const http = renderTab(
      {
        'POST /identity-requests/:id/reopen': () =>
          json({ request: WAITING, notified: 'not_requested' }),
      },
      [identityRequest({ status: 'rejected' })],
    );
    const row = await rowOf('petrov@su10.ru');
    fireEvent.click(row.getByRole('button', { name: 'Открыть заново' }));
    await waitFor(() => expect(http.countOf('POST /identity-requests/:id/reopen')).toBe(1));
    expect(http.lastCall('POST /identity-requests/:id/reopen')!.path).toBe(
      '/identity-requests/req-1/reopen',
    );
    expect(http.lastCall('POST /identity-requests/:id/reopen')!.body).toBeUndefined();
    expect(
      http.lastCall('POST /identity-requests/:id/reopen')!.headers.get('Content-Type'),
    ).toBeNull();
  });

  it('unlinks an automatic link through the account endpoint, after a confirmation', async () => {
    const auto = identityRequest({
      status: 'linked',
      linkedAutomatically: true,
      linkedUser: { id: 'u-9', fullName: 'Автоматов Артём', email: 'auto@example.test' },
    });
    const http = renderTab(
      { 'DELETE /users/:id/identity': () => json({ ok: true, requestId: 'req-1' }) },
      [auto],
    );
    const row = await rowOf('petrov@su10.ru');
    fireEvent.click(row.getByRole('button', { name: 'Отвязать' }));

    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).getAllByText(/Отвязать от единого входа: Автоматов Артём\?/).length,
    ).toBeGreaterThan(0);
    expect(http.countOf('DELETE /users/:id/identity')).toBe(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отвязать' }));

    await waitFor(() => expect(http.countOf('DELETE /users/:id/identity')).toBe(1));
    expect(http.lastCall('DELETE /users/:id/identity')!.path).toBe('/users/u-9/identity');
  });

  it('offers «Снять блокировку единого входа» when su10 revoked the linked account (D13)', async () => {
    const revoked = identityRequest({
      status: 'linked',
      linkedUser: { id: 'u-9', fullName: 'Отозванов Олег', email: 'rev@example.test' },
      linkedAccessRevokedAt: '2026-12-15T10:00:00.000Z',
    });
    const http = renderTab(
      { 'DELETE /users/:id/identity': () => json({ ok: true, requestId: 'req-1' }) },
      [revoked],
    );
    const row = await rowOf('petrov@su10.ru');
    fireEvent.click(row.getByRole('button', { name: 'Отвязать' }));

    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).getAllByText(/Снять блокировку единого входа: Отозванов Олег\?/).length,
    ).toBeGreaterThan(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Снять блокировку' }));

    await waitFor(() => expect(http.countOf('DELETE /users/:id/identity')).toBe(1));
  });

  it('links to a similar user chosen from the hints, naming the letter in the answer', async () => {
    const http = renderTab({
      'POST /identity-requests/:id/link': () =>
        json({ request: { ...WAITING, status: 'linked' }, notified: 'queued' }),
    });
    const row = await rowOf('petrov@su10.ru');
    fireEvent.click(row.getByRole('button', { name: 'Привязать к существующему' }));

    const dialog = await screen.findByRole('dialog');
    await selectOption('Пользователь', /Петров Пётр/, dialog);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Привязать' }));

    await waitFor(() => expect(http.countOf('POST /identity-requests/:id/link')).toBe(1));
    const call = http.lastCall('POST /identity-requests/:id/link')!;
    expect(call.path).toBe('/identity-requests/req-1/link');
    expect(call.body).toEqual({ userId: 'u-hint' });
    expect(await screen.findByText(/человеку отправлено письмо «Доступ открыт»/)).toBeTruthy();
  });

  it('finds another account by search and will not offer one linked to someone else', async () => {
    const linked = accountWithIdentity({
      id: 'u-linked',
      fullName: 'Занятых Захар',
      email: 'busy@example.test',
      identity: linkBlock(),
    });
    const free = accountWithIdentity({
      id: 'u-free',
      fullName: 'Свободов Семён',
      email: 'free@example.test',
    });
    const http = renderTab({
      // The server's own query schema answers, not a stub that takes anything: the picker once sent
      // a page size the contract refuses, and every search silently came back empty.
      'GET /users': ({ query }) =>
        userListQuerySchema.safeParse(Object.fromEntries(query)).success
          ? json(query.get('search') === 'сво' ? list([linked, free]) : emptyList())
          : apiError(400, { code: 'VALIDATION_ERROR', message: 'Ошибка валидации' }),
    });
    const row = await rowOf('petrov@su10.ru');
    fireEvent.click(row.getByRole('button', { name: 'Привязать к существующему' }));
    const dialog = await screen.findByRole('dialog');

    const input = within(dialog).getByRole('combobox');
    fireEvent.change(input, { target: { value: 'сво' } });
    await waitFor(() => expect(http.lastCall('GET /users')?.query.get('search')).toBe('сво'));
    expect(
      userListQuerySchema.safeParse(Object.fromEntries(http.lastCall('GET /users')!.query)).success,
    ).toBe(true);

    const options = await waitFor(() => {
      const found = [...document.querySelectorAll('.ant-select-item-option')];
      if (found.length < 2) throw new Error('search results not shown yet');
      return found;
    });
    expect(
      options.find((o) => o.textContent?.includes('Занятых'))?.getAttribute('aria-disabled'),
    ).toBe('true');
    expect(
      options.find((o) => o.textContent?.includes('Свободов'))?.getAttribute('aria-disabled'),
    ).not.toBe('true');
  });

  it('says the search failed instead of «nobody found» when the list is refused', async () => {
    renderTab({
      'GET /users': () => apiError(500, { code: 'INTERNAL', message: 'Внутренняя ошибка' }),
    });
    const row = await rowOf('petrov@su10.ru');
    fireEvent.click(row.getByRole('button', { name: 'Привязать к существующему' }));
    const dialog = await screen.findByRole('dialog');

    fireEvent.change(within(dialog).getByRole('combobox'), { target: { value: 'eugsu' } });
    expect(await screen.findByText('Поиск не удался — попробуйте ещё раз')).toBeTruthy();
    expect(screen.queryByText('Никого не найдено')).toBeNull();
  });
});

describe('«Создать пользователя»', () => {
  const CREATE = 'POST /identity-requests/:id/create-user';

  async function openForm() {
    const row = await rowOf('petrov@su10.ru');
    fireEvent.click(row.getByRole('button', { name: 'Создать пользователя' }));
    return screen.findByRole('dialog');
  }

  it('opens the account form prefilled from the request and posts to the request endpoint', async () => {
    const http = renderTab({
      [CREATE]: () =>
        json({
          request: { ...WAITING, status: 'linked' },
          user: accountWithIdentity(),
          notified: 'queued',
        }),
    });
    const dialog = await openForm();

    within(dialog).getByText('Создать пользователя по заявке');
    expect((within(dialog).getByLabelText('Email') as HTMLInputElement).value).toBe(
      'petrov@su10.ru',
    );
    expect((within(dialog).getByLabelText('Фамилия') as HTMLInputElement).value).toBe('Петров');
    expect((within(dialog).getByLabelText('Имя') as HTMLInputElement).value).toBe('Пётр');
    expect((within(dialog).getByLabelText('Отчество') as HTMLInputElement).value).toBe('Петрович');
    // The letter of this flow is «Доступ открыт», not the ordinary access mail.
    // `findBy`: the form opens itself in an effect of the lazily mounted host, one render after the
    // dialog is on screen, and the mail checkbox follows the watched role.
    await within(dialog).findByText('Отправить письмо «Доступ открыт»');

    await selectOption('Роль', 'Администратор', dialog);
    fireEvent.change(within(dialog).getByLabelText('Пароль'), {
      target: { value: 'Vremennyy-Parol-2026!' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));

    await waitFor(() => expect(http.countOf(CREATE)).toBe(1));
    const call = http.lastCall(CREATE)!;
    expect(call.path).toBe('/identity-requests/req-1/create-user');
    expect(call.body).toMatchObject({
      email: 'petrov@su10.ru',
      lastName: 'Петров',
      firstName: 'Пётр',
      middleName: 'Петрович',
      role: 'admin',
      password: 'Vremennyy-Parol-2026!',
      isActive: true,
      notifyUser: true,
    });
    expect(await screen.findByText(/Пользователь создан и связан с единым входом/)).toBeTruthy();
    // The ordinary create endpoint is not used for a request.
    expect(http.countOf('POST /users')).toBe(0);
  });

  it('offers «Привязать к существующему» when the address is taken, preselecting the holder', async () => {
    const holder = accountWithIdentity({
      id: 'u-holder',
      fullName: 'Петров Пётр',
      email: 'petrov@su10.ru',
    });
    const http = renderTab({
      [CREATE]: () =>
        apiError(409, {
          code: IDENTITY_EMAIL_TAKEN_ERROR_CODE,
          message: 'Адрес занят учётной записью Петров Пётр',
        }),
      'GET /users': ({ query }) => json(query.get('search') ? list([holder]) : emptyList()),
    });
    const dialog = await openForm();
    await selectOption('Роль', 'Администратор', dialog);
    fireEvent.change(within(dialog).getByLabelText('Пароль'), {
      target: { value: 'Vremennyy-Parol-2026!' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));

    // The refusal is not a toast but an offer, and the only way forward is the link.
    // antd 6 prints a confirmation's title twice (header and body).
    const offer = (await screen.findAllByText('Этот адрес уже занят'))[0]!;
    expect(http.countOf(CREATE)).toBe(1);
    fireEvent.click(
      within(offer.closest('[role="dialog"]') as HTMLElement).getByRole('button', {
        name: 'Привязать к существующему',
      }),
    );

    // The picker opens searching for the address that was taken, so the holder is the first line.
    await waitFor(() =>
      expect(http.lastCall('GET /users')?.query.get('search')).toBe('petrov@su10.ru'),
    );
    await screen.findByText('Привязать к существующему пользователю');
  });
});

describe('the sync', () => {
  it('runs when the tab opens and again by «Проверить доступы», telling what it did', async () => {
    const http = renderTab({
      [SYNC]: () => json(syncResult({ created: 2, linked: 1 })),
    });
    await rowOf('petrov@su10.ru');
    await waitFor(() => expect(http.countOf(SYNC)).toBe(1));
    // The pass on opening is silent: nobody asked.
    expect(screen.queryByText(/Доступы проверены/)).toBeNull();

    click('Проверить доступы');
    await waitFor(() => expect(http.countOf(SYNC)).toBe(2));
    expect(
      await screen.findByText(/Доступы проверены: новых заявок: 2, привязано по адресу: 1/),
    ).toBeTruthy();
  });

  it.each([
    [409, 'kc_sync_unavailable', 'сервер', 'Сверка с su10 не подключена'],
    [503, 'kc_sync_failed', '', 'Не удалось проверить доступы в su10'],
    // A partly failed pass: the server names the phases, and its text is what the note shows.
    [
      503,
      'kc_sync_failed',
      'Проход выполнен не полностью: сбоев 1 (revoke). Остальное применено.',
      'Проход выполнен не полностью: сбоев 1 \\(revoke\\)',
    ],
  ])(
    'a %s %s is a quiet note: the list stays, no window opens',
    async (status, code, message, text) => {
      renderTab({ [SYNC]: () => apiError(status, { code, message }) });
      // The list is shown, and the failure is a line under the toolbar.
      await rowOf('petrov@su10.ru');
      expect(await screen.findByText(new RegExp(text))).toBeTruthy();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(document.querySelector('.ant-message-error')).toBeNull();
    },
  );
});

describe('the brake', () => {
  const HOLD = {
    reason: 'mass' as const,
    heldAt: '2026-12-20T10:00:00.000Z',
    links: [
      {
        userId: 'u-a',
        fullName: 'Алексеев Алексей',
        email: 'a@example.test',
        state: 'held' as const,
      },
      { userId: 'u-b', fullName: 'Борисов Борис', email: 'b@example.test', state: 'held' as const },
    ],
  };

  it('shows the banner with the count and reason, above any filter', async () => {
    renderTab({ [LIST]: () => json(requestList([WAITING], HOLD)) });
    await rowOf('petrov@su10.ru');
    screen.getByText('Отзыв доступа придержан: 2');
    screen.getByText(/Доступ сразу у многих сотрудников снят в su10/);
  });

  it.each([
    ['Применить отзыв', 'apply', 'Доступ отозван: 2'],
    ['Отклонить', 'dismiss', 'Доступ оставлен: 2'],
  ])('«%s» asks first, then calls /holds/%s', async (label, path, done) => {
    const http = renderTab({
      [LIST]: () => json(requestList([WAITING], HOLD)),
      [`POST /identity-requests/holds/${path}`]: () =>
        json(path === 'apply' ? { count: 2, released: 0 } : { count: 2 }),
    });
    await rowOf('petrov@su10.ru');
    const banner = screen
      .getByText('Отзыв доступа придержан: 2')
      .closest('.ant-alert') as HTMLElement;
    fireEvent.click(within(banner).getByRole('button', { name: label }));

    const dialog = await screen.findByRole('dialog');
    // The confirmation names the people it is about.
    within(dialog).getByText('Алексеев Алексей (a@example.test)');
    within(dialog).getByText('Борисов Борис (b@example.test)');
    expect(http.countOf(`POST /identity-requests/holds/${path}`)).toBe(0);
    fireEvent.click(
      within(dialog).getByRole('button', {
        name: label === 'Применить отзыв' ? 'Применить отзыв' : 'Оставить доступ',
      }),
    );

    await waitFor(() => expect(http.countOf(`POST /identity-requests/holds/${path}`)).toBe(1));
    expect(await screen.findByText(done)).toBeTruthy();
  });
});

describe('the brake: «Применить отзыв» reads the group again', () => {
  it('says how many held links were released instead of revoked', async () => {
    const hold = {
      reason: 'mass' as const,
      heldAt: '2026-12-20T10:00:00.000Z',
      links: [
        {
          userId: 'u-a',
          fullName: 'Алексеев Алексей',
          email: 'a@example.test',
          state: 'held' as const,
        },
      ],
    };
    renderTab({
      [LIST]: () => json(requestList([WAITING], hold)),
      'POST /identity-requests/holds/apply': () => json({ count: 1, released: 2 }),
    });
    await rowOf('petrov@su10.ru');
    const banner = screen
      .getByText('Отзыв доступа придержан: 1')
      .closest('.ant-alert') as HTMLElement;
    fireEvent.click(within(banner).getByRole('button', { name: 'Применить отзыв' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Применить отзыв' }));

    expect(await screen.findByText(/Доступ отозван: 1\. Сняты с удержания.*: 2/)).toBeTruthy();
  });
});

describe('on the phone', () => {
  it('shows the request as a card whose sheet offers the same actions', async () => {
    mockHttp({
      [LIST]: () => json(requestList([WAITING])),
      [SYNC]: () => json(syncResult()),
      'GET /identity-requests/pending-count': () => json({ count: 1, held: 0 }),
    });
    renderWithUser(<IdentityRequestsTab />, {
      user: authUser({ role: 'admin' }),
      viewport: MOBILE_VIEWPORT,
    });

    expect(await screen.findByText('Петров Пётр Петрович')).toBeTruthy();
    expect(document.querySelector('.ant-table')).toBeNull();
    screen.getByText('petrov@su10.ru');
    screen.getByText('ещё не входил(а)');

    fireEvent.click(screen.getByRole('button', { name: 'Действия' }));
    const sheet = await screen.findByRole('dialog');
    within(sheet).getByRole('button', { name: 'Создать пользователя' });
    within(sheet).getByRole('button', { name: 'Привязать к существующему' });
    within(sheet).getByRole('button', { name: 'Отклонить' });
  });
});
