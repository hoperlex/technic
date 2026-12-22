import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { json, mockHttp, type HttpMock } from './http';
import { renderWithUser } from './render';
import { authUser } from './factories/auth';
import { emptyList, list } from './factories/common';
import { accountWithIdentity, linkBlock } from './factories/identity';
import { UsersTab } from '../src/pages/admin/UsersTab';

/**
 * The su10 marks of the users registry and the unlink action (ADR 0266, D5, D7, D13).
 *
 * The registry must tell an administrator three things at a glance: this account signs in through
 * su10 too, su10 has closed its password (D7), and su10 knows the person under another name or
 * address (D5). And it must offer the one way back — unlink — only where there is a link, with a
 * confirmation that says the account becomes password-only.
 */

const LINKED = accountWithIdentity({
  id: 'u-linked',
  email: 'linked@example.test',
  fullName: 'Связанный Семён Петрович',
  identity: linkBlock({ source: 'request' }),
});
const REVOKED = accountWithIdentity({
  id: 'u-revoked',
  email: 'revoked@example.test',
  fullName: 'Отозванный Олег Петрович',
  identity: linkBlock({ accessRevokedAt: '2026-12-15T10:00:00.000Z' }),
});
const DIFFERENT = accountWithIdentity({
  id: 'u-diff',
  email: 'portal@example.test',
  fullName: 'Разный Роман Петрович',
  identity: linkBlock({ kcEmail: 'su10.roman@su10.ru', kcFullName: 'Roman Raznyy' }),
});
const SAME = accountWithIdentity({
  id: 'u-same',
  email: 'same@example.test',
  fullName: 'Тот Же Тимофей',
  // Differs only in case and spacing: the same person, so nothing to show.
  identity: linkBlock({ kcEmail: 'Same@Example.test', kcFullName: ' тот  же тимофей ' }),
});
const PLAIN = accountWithIdentity({
  id: 'u-plain',
  email: 'plain@example.test',
  fullName: 'Простой Павел',
});

const UNLINK = 'DELETE /users/:id/identity';

function renderTab(accounts = [LINKED, REVOKED, DIFFERENT, SAME, PLAIN]): HttpMock {
  const http = mockHttp({
    'GET /users': () => json(list(accounts)),
    'GET /users/pending-count': () => json({ count: 0 }),
    'GET /objects': () => json(emptyList()),
    'GET /departments': () => json(emptyList()),
    'GET /counterparties': () => json(emptyList()),
    'GET /grants': () => json(emptyList()),
    [UNLINK]: () => json({ ok: true }),
  });
  renderWithUser(<UsersTab />, { user: authUser({ role: 'admin' }) });
  return http;
}

const rowOf = async (email: string) => {
  const row = await waitFor(() => {
    const found = [...document.querySelectorAll('tbody tr')].find((tr) =>
      tr.textContent?.includes(email),
    );
    if (!found) throw new Error(`no row of ${email}`);
    return found as HTMLElement;
  });
  return within(row);
};

async function menuItem(email: string, label: string): Promise<HTMLElement | null> {
  const row = await rowOf(email);
  fireEvent.click(row.getAllByRole('button').at(-1)!);
  return screen.queryByText(label);
}

describe('marks in the registry', () => {
  it('marks a linked account and only that one', async () => {
    renderTab();
    const linked = await rowOf('linked@example.test');
    linked.getByText('связан с единым входом');
    expect((await rowOf('plain@example.test')).queryByText('связан с единым входом')).toBeNull();
  });

  it('marks an account whose access su10 revoked', async () => {
    renderTab();
    const revoked = await rowOf('revoked@example.test');
    revoked.getByText('связан с единым входом');
    revoked.getByText('доступ отозван в едином входе');
    expect(
      (await rowOf('linked@example.test')).queryByText('доступ отозван в едином входе'),
    ).toBeNull();
  });

  it('shows the su10 name and address only when they differ from the portal ones (D5)', async () => {
    renderTab();
    (await rowOf('portal@example.test')).getByText('в su10: Roman Raznyy, su10.roman@su10.ru');
    expect((await rowOf('same@example.test')).queryByText(/в su10:/)).toBeNull();
  });
});

describe('«Отвязать»', () => {
  it('is offered for a linked account, with a confirmation that names the consequence', async () => {
    const http = renderTab();
    await menuItem('linked@example.test', 'Отвязать от единого входа');
    fireEvent.click(await screen.findByText('Отвязать от единого входа'));

    const dialog = await screen.findByRole('dialog');
    within(dialog).getByText(/Учётка станет обычной — только с паролем/);
    expect(http.countOf(UNLINK)).toBe(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отвязать' }));

    await waitFor(() => expect(http.countOf(UNLINK)).toBe(1));
    expect(http.lastCall(UNLINK)!.path).toBe('/users/u-linked/identity');
    // The registry was read again: the card carries the link block.
    await waitFor(() => expect(http.countOf('GET /users')).toBeGreaterThan(1));
  });

  it('is named «Снять блокировку единого входа» for a revoked account and says the password returns', async () => {
    const http = renderTab();
    await menuItem('revoked@example.test', 'Снять блокировку единого входа');
    fireEvent.click(await screen.findByText('Снять блокировку единого входа'));

    const dialog = await screen.findByRole('dialog');
    within(dialog).getByText(/вход по паролю закрыт.*пароль снова заработает/);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Снять блокировку' }));

    await waitFor(() => expect(http.countOf(UNLINK)).toBe(1));
    expect(http.lastCall(UNLINK)!.path).toBe('/users/u-revoked/identity');
  });

  it('is absent for an account without a link, and the password commands stay', async () => {
    renderTab();
    await menuItem('plain@example.test', 'Сменить пароль');
    expect(await screen.findByText('Сменить пароль')).toBeTruthy();
    expect(screen.queryByText('Отвязать от единого входа')).toBeNull();
    expect(screen.queryByText('Снять блокировку единого входа')).toBeNull();
  });
});

describe('the account card', () => {
  it('shows the su10 block of the account being edited', async () => {
    renderTab();
    const row = await rowOf('portal@example.test');
    fireEvent.click(row.getAllByRole('button').at(-1)!);
    fireEvent.click(await screen.findByText('Редактировать'));

    const dialog = await screen.findByRole('dialog');
    within(dialog).getByText('связан с единым входом');
    within(dialog).getByText('в su10: Roman Raznyy, su10.roman@su10.ru');
  });
});
