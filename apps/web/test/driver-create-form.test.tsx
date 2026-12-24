import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { DriversTab } from '../src/pages/directories/DriversTab';
import { json, mockHttp } from './http';
import { renderWithUser } from './render';
import { list } from './factories/common';

/**
 * The create form of a driver: the specialty is suggested from titles already on cards, and the
 * documents are chosen by checkboxes, independently of the title (ADR 0095, amendment of
 * 24.12.2026). What is checked here is the request body: an unchecked document must not travel.
 */

function mockDirectory() {
  return mockHttp({
    'GET /drivers': () => json(list([])),
    'GET /drivers/license-categories': () => json([]),
    'GET /drivers/job-titles': () =>
      json([{ jobTitle: 'Машинист экскаватора', credentialTypeCode: 'tractor_license', count: 2 }]),
    'POST /drivers': () => json({ id: 'p1' }, 201),
  });
}

async function openForm() {
  fireEvent.click((await screen.findByText('Добавить водителя')).closest('button')!);
  // The registry behind the modal has inputs with the same labels.
  const dialog = within(await screen.findByRole('dialog'));
  const type = (label: string, value: string) =>
    fireEvent.change(dialog.getByLabelText(label), { target: { value } });
  type('Фамилия', 'Петров');
  type('Имя', 'Пётр');
  type('СНИЛС', '112-233-445 95');
  return type;
}

const submit = () => fireEvent.click(screen.getByText('Сохранить').closest('button')!);

describe('new driver form', () => {
  it('sends the chosen title and only the checked tractor license', async () => {
    const http = mockDirectory();
    renderWithUser(<DriversTab />);
    const type = await openForm();

    type('Специальность', 'Машинист экскаватора');
    fireEvent.click(screen.getByLabelText('Водительское удостоверение'));
    fireEvent.click(screen.getByLabelText('Удостоверение тракториста-машиниста'));
    await waitFor(() => expect(screen.getAllByLabelText('Номер')).toHaveLength(1));
    type('Номер', '123456');
    submit();

    await waitFor(() => expect(http.countOf('POST /drivers')).toBe(1));
    const body = http.lastCall('POST /drivers')!.body as Record<string, unknown>;
    expect(body.jobTitle).toBe('Машинист экскаватора');
    expect(body.license).toMatchObject({ credentialType: 'tractor_license', number: '123456' });
    expect(body.secondLicense).toBeUndefined();
  });

  it('saves a card with no document at all', async () => {
    const http = mockDirectory();
    renderWithUser(<DriversTab />);
    await openForm();

    fireEvent.click(screen.getByLabelText('Водительское удостоверение'));
    await waitFor(() => expect(screen.queryByPlaceholderText('482645')).toBeNull());
    submit();

    await waitFor(() => expect(http.countOf('POST /drivers')).toBe(1));
    const body = http.lastCall('POST /drivers')!.body as Record<string, unknown>;
    expect(body.jobTitle).toBe('Водитель');
    expect(body.license).toBeUndefined();
  });
});
