import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { AuthUser, ServiceRequestDto } from '@technic/contracts';
import { json, mockHttp, type RouteMap } from './http';
import { renderWithUser } from './render';
import { emptyList, list } from './factories/common';
import { serviceOperator, serviceRequest } from './factories/service';
import { objectDto } from './factories/waste';
import { MOBILE_VIEWPORT } from './viewport';
import { RequestsTab } from '../src/pages/service/RequestsTab';

/**
 * Who asked and since when, instead of «Ждёт: …» (customer remark 2, ADR 0253).
 *
 * The wait did not leave the portal: the desktop status tag keeps its age suffix, and the column
 * «Ждёт» stays. What changed is the line next to the status on the phone card and in the detail
 * card: it names the requester (the «Заявитель» field, the person to call) and the day the request
 * was filed. A request that does not answer "whose is it" in either place sends people to the chat
 * to ask, which is what the customer complained about.
 */

const OPERATOR: AuthUser = serviceOperator();

const REQUEST = serviceRequest({
  responsibleName: 'Петров П. П.',
  createdAt: '2026-11-18T09:00:00.000Z',
  // A comment the form no longer asks: it stays readable on an old request.
  comment: '',
});

function routes(items: ServiceRequestDto[]): RouteMap {
  return {
    'GET /service-requests': () => json(list(items)),
    'GET /service-requests/executor-candidates': () => json({ items: [] }),
    'GET /service-requests/:id': ({ params }) =>
      json(items.find((r) => r.id === params.id) ?? items[0]!),
    'GET /service-requests/:id/history': () => json([]),
    'GET /objects': () => json(list([objectDto()])),
    'GET /departments': () => json(emptyList()),
    'GET /counterparties': () => json(emptyList()),
    'GET /office-equipment': () => json(emptyList()),
    'GET /office-equipment-types': () => json(emptyList()),
  };
}

describe('заявитель и дата создания вместо «Ждёт»', () => {
  it('телефонная карточка: «Петров П. П. · 18.11.2026», строки «Ждёт:» нет', async () => {
    mockHttp(routes([REQUEST]));
    renderWithUser(<RequestsTab />, { user: OPERATOR, viewport: MOBILE_VIEWPORT });

    await screen.findByText('СО-14');
    const card = document.querySelector<HTMLElement>('.list-card')!;
    expect(within(card).getByText('Петров П. П. · 18.11.2026')).toBeDefined();
    expect(within(card).queryByText(/^Ждёт:/)).toBeNull();
  });

  it('карточка заявки: строка статуса несёт то же, а слов «ждёт …» в ней нет', async () => {
    mockHttp(routes([REQUEST]));
    renderWithUser(<RequestsTab />, { user: OPERATOR });

    fireEvent.click(await screen.findByText('СО-14'));
    const modal = await waitFor(() => {
      const wrap = [...document.querySelectorAll<HTMLElement>('.ant-modal-wrap')].find(
        (el) => el.querySelector('.ant-modal-title')?.textContent === 'Заявка СО-14',
      );
      if (!wrap) throw new Error('карточка не открылась');
      return wrap;
    });

    expect(within(modal).getByText('Петров П. П. · 18.11.2026')).toBeDefined();
    expect(within(modal).queryByText(/^ждёт /)).toBeNull();
    // The label of the requester row is the new word too.
    expect(within(modal).getByText('Заявитель')).toBeDefined();
    expect(within(modal).queryByText('Кто обращается')).toBeNull();
  });
});
