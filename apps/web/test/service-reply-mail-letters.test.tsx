import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { QueryClient } from '@tanstack/react-query';
import {
  canHandleUnmatchedServiceMail,
  type AuthUser,
  type ServiceReplyMailLetterDto,
  type ServiceReplyMailLetterPageDto,
  type ServiceReplyMailLetterRowDto,
  type ServiceReplyMailSummaryDto,
} from '@technic/contracts';
import { apiError, json, mockHttp, type HttpMock, type RouteMap } from './http';
import { createTestQueryClient, renderWithUser } from './render';
import { authUser } from './factories/auth';
import { emptyList } from './factories/common';
import { officeEquipmentKeys } from '@entities/office-equipment';
import { serviceRequestKeys } from '@entities/service-request';
import { ServiceRequestsPage } from '../src/pages/service/ServiceRequestsPage';
import {
  LETTERS_EMPTY_TEXT,
  UnmatchedMailLetters,
} from '../src/pages/service/UnmatchedMailLetters';

/**
 * The list of unmatched reply letters (ADR 0258, the list section), against frozen DTOs.
 *
 * What is proved is what the screen is written for, and nothing beyond it:
 *
 *   1. THE TAB EXISTS ONLY FOR WHO MAY USE IT AND ONLY ONCE THE INTAKE HAS LEFT A TRACE. The right is
 *      the contracts' predicate, the server's own; a requester and a contractor neither see the tab
 *      nor send the summary request. A portal where the intake never ran shows no tab — an empty one
 *      would only raise the question of whether the mail works.
 *   2. THE BADGE IS THE SERVER'S COUNT, and a zero count with a trace shows the tab without a number.
 *   3. THE LIST SAYS WHY EACH LETTER WAS NOT PLACED, in the contracts' words, and says plainly when
 *      the raw letter is gone, so that nobody hunts for an attach button that cannot work.
 *   4. ATTACHING SENDS THE NUMBER AND THE NOTE, guesses the number from the subject's request unless
 *      it is closed, and tells the outcome in words (the files that did not come with the message
 *      are named). A letter whose raw is gone cannot be attached from the screen.
 *   5. DISCARDING ASKS, and names the consequence.
 */

const REVIEWER: AuthUser = authUser({
  role: 'shtab',
  constructionObjectIds: ['obj-1'],
  addons: ['office_equipment_operator'],
});
const REQUESTER: AuthUser = authUser({ role: 'shtab', constructionObjectIds: ['obj-1'] });
const CONTRACTOR: AuthUser = authUser({ role: 'operator', counterpartyType: 'service' });

const SUMMARY_ROUTE = 'GET /service-reply-mail/letters/summary';

const row = (over: Partial<ServiceReplyMailLetterRowDto> = {}): ServiceReplyMailLetterRowDto => ({
  id: 'let-1',
  receivedAt: '2026-12-02T07:00:00.000Z',
  fromAddress: 'ivan@contractor.example',
  fromName: 'Иван Сервисов',
  subject: 'Картриджи привезём в пятницу',
  reason: 'no_number',
  preview: 'Картриджи привезём в пятницу, позвоните.',
  attachmentCount: 1,
  rawAvailable: true,
  attachable: true,
  ...over,
});

const page = (items: ServiceReplyMailLetterRowDto[]): ServiceReplyMailLetterPageDto => ({
  items,
  total: items.length,
  page: 1,
  pageSize: 50,
});

const letter = (over: Partial<ServiceReplyMailLetterDto> = {}): ServiceReplyMailLetterDto => ({
  id: 'let-1',
  receivedAt: '2026-12-02T07:00:00.000Z',
  sentAt: '2026-12-02T06:59:00.000Z',
  fromAddress: 'ivan@contractor.example',
  fromName: 'Иван Сервисов',
  subject: 'Картриджи привезём в пятницу',
  reason: 'no_number',
  sizeBytes: 4_000,
  text: 'Картриджи привезём в пятницу, позвоните.',
  attachments: [
    {
      name: 'schet-0107.pdf',
      size: 1200,
      contentType: 'application/pdf',
      state: 'held',
      reason: null,
    },
  ],
  attachmentCount: 1,
  rawAvailable: true,
  attachable: true,
  request: null,
  ...over,
});

const summary = (over: Partial<ServiceReplyMailSummaryDto> = {}): ServiceReplyMailSummaryDto => ({
  count: 3,
  intakeSeen: true,
  ...over,
});

/** The routes the module page asks for, with the letters' summary left to the scenario. */
const PAGE_ROUTES: RouteMap = {
  'GET /service-requests': () => json(emptyList()),
  'GET /service-requests/warranties': () => json(emptyList()),
  'GET /service-requests/waiting-count': () => json({ count: 0 }),
  'GET /counterparties': () => json(emptyList()),
  'GET /objects': () => json(emptyList()),
  'GET /departments': () => json(emptyList()),
};

function renderPage(user: AuthUser, routes: RouteMap, search = ''): HttpMock {
  const http = mockHttp({ ...PAGE_ROUTES, ...routes });
  renderWithUser(<ServiceRequestsPage />, { user, route: `/office-equipment${search}` });
  return http;
}

describe('the tab «Нераспознанные письма»', () => {
  it('is there for «Ведение» once the intake has left a trace, with the server’s count in it', async () => {
    expect(canHandleUnmatchedServiceMail(REVIEWER)).toBe(true);
    renderPage(REVIEWER, {
      [SUMMARY_ROUTE]: () => json(summary({ count: 3 })),
      'GET /service-reply-mail/letters': () => json(page([row()])),
    });

    expect(await screen.findByRole('tab', { name: 'Нераспознанные письма (3)' })).toBeTruthy();
  });

  it('shows no number when nothing waits, but still shows the tab after the intake ran', async () => {
    renderPage(REVIEWER, {
      [SUMMARY_ROUTE]: () => json(summary({ count: 0 })),
      'GET /service-reply-mail/letters': () => json(page([])),
    });

    expect(await screen.findByRole('tab', { name: 'Нераспознанные письма' })).toBeTruthy();
  });

  it('does not exist while the intake has never been seen: no tab to sit empty', async () => {
    const http = renderPage(REVIEWER, {
      [SUMMARY_ROUTE]: () => json(summary({ count: 0, intakeSeen: false })),
    });

    await screen.findByRole('tab', { name: 'Заявки' });
    await waitFor(() => expect(http.countOf(SUMMARY_ROUTE)).toBe(1));
    expect(screen.queryByRole('tab', { name: /Нераспознанные письма/u })).toBeNull();
  });

  it('is not shown to a requester or a contractor, and they never ask the server for the count', async () => {
    for (const user of [REQUESTER, CONTRACTOR]) {
      expect(canHandleUnmatchedServiceMail(user)).toBe(false);
      const http = renderPage(user, {});
      await screen.findByRole('tab', { name: 'Заявки' });
      expect(screen.queryByRole('tab', { name: /Нераспознанные письма/u })).toBeNull();
      expect(http.countOf(SUMMARY_ROUTE)).toBe(0);
      document.body.innerHTML = '';
    }
  });

  it('reads the list again when the tab is switched back to, as the section does for the requests', async () => {
    const http = renderPage(REVIEWER, {
      [SUMMARY_ROUTE]: () => json(summary({ count: 1 })),
      'GET /service-reply-mail/letters': () => json(page([row()])),
    });

    fireEvent.click(await screen.findByRole('tab', { name: 'Нераспознанные письма (1)' }));
    expect(await screen.findByText('Картриджи привезём в пятницу')).toBeTruthy();
    expect(http.countOf('GET /service-reply-mail/letters')).toBe(1);

    fireEvent.click(screen.getByRole('tab', { name: 'Заявки' }));
    fireEvent.click(screen.getByRole('tab', { name: /Нераспознанные письма/u }));
    await waitFor(() => expect(http.countOf('GET /service-reply-mail/letters')).toBe(2));
  });

  it('falls back to the first tab for a link to it when the tab is not theirs', async () => {
    renderPage(REQUESTER, {}, '?tab=letters');

    const requests = await screen.findByRole('tab', { name: 'Заявки' });
    expect(requests.getAttribute('aria-selected')).toBe('true');
  });
});

describe('the list of letters', () => {
  function renderList(over: RouteMap = {}, queryClient?: QueryClient): HttpMock {
    const http = mockHttp({
      'GET /service-reply-mail/letters': () => json(page([row()])),
      'GET /service-reply-mail/letters/:id': () => json(letter()),
      ...over,
    });
    renderWithUser(<UnmatchedMailLetters />, {
      user: REVIEWER,
      ...(queryClient ? { queryClient } : {}),
    });
    return http;
  }

  it('says why each letter was not placed, in the words of the contracts, and when the raw is gone', async () => {
    renderList({
      'GET /service-reply-mail/letters': () =>
        json(
          page([
            row(),
            row({
              id: 'let-2',
              subject: 'Старое письмо',
              reason: 'too_large',
              rawAvailable: false,
              attachable: false,
              attachmentCount: 0,
              preview: '',
            }),
            // A letter that was stored and could not be read: its raw is there, the attach is not.
            row({
              id: 'let-3',
              subject: 'Битое письмо',
              reason: 'parse_failed',
              attachable: false,
              attachmentCount: 0,
              preview: '',
            }),
          ]),
        ),
    });

    expect(await screen.findByText('Картриджи привезём в пятницу')).toBeTruthy();
    expect(screen.getByText('В теме нет номера заявки')).toBeTruthy();
    expect(screen.getByText('Письмо больше допустимого размера и не загружалось')).toBeTruthy();
    // Each of the two that cannot be attached says why, in its own words; the third is open.
    expect(screen.getAllByText(/исходного письма уже нет/u)).toHaveLength(1);
    expect(screen.getAllByText(/письмо не удалось прочитать/u)).toHaveLength(1);
    expect(screen.getAllByText('Открыть')).toHaveLength(3);
  });

  it('says plainly that nothing waits', async () => {
    renderList({ 'GET /service-reply-mail/letters': () => json(page([])) });

    expect(await screen.findByText(LETTERS_EMPTY_TEXT)).toBeTruthy();
  });

  it('attaches by number: sends the number and the note and tells what came with the message', async () => {
    // What the new message in the request's discussion makes stale is the chat's own set of keys
    // (the feed of THAT request, the lists, the equipment cards); the page passes it in.
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(serviceRequestKeys.chat('rq-12'), { items: [] });
    queryClient.setQueryData(officeEquipmentKeys.root, { items: [] });
    const http = renderList(
      {
        'GET /service-reply-mail/letters/:id': () =>
          json(
            letter({ request: { id: 'rq-12', number: 'СО-12', status: 'in_work', closed: false } }),
          ),
        'POST /service-reply-mail/letters/:id/attach': () =>
          json({
            requestId: 'rq-12',
            requestNumber: 'СО-12',
            chatMessageId: 'msg-1',
            filesAttached: 1,
            filesSkipped: 2,
          }),
      },
      queryClient,
    );
    fireEvent.click(await screen.findByText('Открыть'));

    // The letter reads whole: its text, its sender, the reason, the attachment's name.
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText(/позвоните/u)).toBeTruthy();
    expect(within(dialog).getByText('schet-0107.pdf')).toBeTruthy();
    expect(within(dialog).getByText('В теме нет номера заявки')).toBeTruthy();
    // The request the subject named is the first guess for the number.
    const input = await within(dialog).findByLabelText('Номер заявки');
    await waitFor(() => expect((input as HTMLInputElement).value).toBe('12'));

    fireEvent.change(within(dialog).getByLabelText('Заметка (необязательно)'), {
      target: { value: 'Вручную' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Привязать к заявке' }));

    await waitFor(() =>
      expect(http.countOf('POST /service-reply-mail/letters/:id/attach')).toBe(1),
    );
    expect(http.lastCall('POST /service-reply-mail/letters/:id/attach')?.body).toEqual({
      requestNumber: 12,
      note: 'Вручную',
    });
    // The outcome is told in words, the skipped files named — and not as a bare «готово».
    expect(
      await screen.findByText(
        'Письмо привязано к заявке СО-12, вложений приложено: 1, не приложено: 2',
      ),
    ).toBeTruthy();
    // The feed of that request and the equipment cards are stale now: the chat's own list.
    await waitFor(() => {
      expect(queryClient.getQueryState(serviceRequestKeys.chat('rq-12'))?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(officeEquipmentKeys.root)?.isInvalidated).toBe(true);
    });
  });

  it('does not guess the number from a closed request, and refuses to attach with no number', async () => {
    const http = renderList({
      'GET /service-reply-mail/letters/:id': () =>
        json(
          letter({
            reason: 'request_closed',
            request: { id: 'rq-9', number: 'СО-9', status: 'accepted', closed: true },
          }),
        ),
    });
    fireEvent.click(await screen.findByText('Открыть'));
    const dialog = await screen.findByRole('dialog');

    expect(await within(dialog).findByText(/закрыта, писать в неё нельзя/u)).toBeTruthy();
    const input = within(dialog).getByLabelText('Номер заявки') as HTMLInputElement;
    expect(input.value).toBe('');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Привязать к заявке' }));
    expect(await within(dialog).findByText('Введите номер заявки')).toBeTruthy();
    expect(http.countOf('POST /service-reply-mail/letters/:id/attach')).toBe(0);
  });

  it('cannot attach a letter whose raw is gone: it says so and leaves only the discard', async () => {
    const http = renderList({
      'GET /service-reply-mail/letters/:id': () =>
        json(
          letter({
            rawAvailable: false,
            attachable: false,
            reason: 'too_large',
            attachments: [],
          }),
        ),
    });
    fireEvent.click(await screen.findByText('Открыть'));
    const dialog = await screen.findByRole('dialog');

    expect(
      await within(dialog).findByText(
        'Исходного письма уже нет: вложения взять неоткуда. Письмо можно только отбросить.',
      ),
    ).toBeTruthy();
    const attachButton = within(dialog).getByRole('button', { name: 'Привязать к заявке' });
    expect((attachButton as HTMLButtonElement).disabled).toBe(true);
    expect((within(dialog).getByLabelText('Номер заявки') as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(attachButton);
    expect(http.countOf('POST /service-reply-mail/letters/:id/attach')).toBe(0);
    expect(
      (within(dialog).getByRole('button', { name: 'Отбросить' }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it('cannot attach a letter that was stored but could not be read, and does not say its raw is gone', async () => {
    const http = renderList({
      'GET /service-reply-mail/letters/:id': () =>
        json(letter({ attachable: false, reason: 'parse_failed', text: '', attachments: [] })),
    });
    fireEvent.click(await screen.findByText('Открыть'));
    const dialog = await screen.findByRole('dialog');

    expect(
      await within(dialog).findByText('Письмо не удалось прочитать. Его можно только отбросить.'),
    ).toBeTruthy();
    expect(within(dialog).queryByText(/Исходного письма уже нет/u)).toBeNull();
    const attachButton = within(dialog).getByRole('button', { name: 'Привязать к заявке' });
    expect((attachButton as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(attachButton);
    expect(http.countOf('POST /service-reply-mail/letters/:id/attach')).toBe(0);
  });

  it('shows the server’s refusal in words when somebody decided the letter first', async () => {
    renderList({
      'GET /service-reply-mail/letters/:id': () => json(letter()),
      'POST /service-reply-mail/letters/:id/attach': () =>
        apiError(409, {
          code: 'service_reply_mail_handled',
          message: 'Письмо уже разобрано — обновите список',
        }),
    });
    fireEvent.click(await screen.findByText('Открыть'));
    const dialog = await screen.findByRole('dialog');
    const input = await within(dialog).findByLabelText('Номер заявки');
    fireEvent.change(input, { target: { value: '5' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Привязать к заявке' }));

    expect(await screen.findByText('Письмо уже разобрано — обновите список')).toBeTruthy();
  });

  it('asks before discarding, names the consequence, and sends the discard', async () => {
    const http = renderList({
      'POST /service-reply-mail/letters/:id/discard': () => json({ id: 'let-1' }),
    });
    fireEvent.click(await screen.findByText('Отбросить'));

    expect(
      await screen.findByText(
        'Письмо уйдёт из списка и в заявку не попадёт. Вернуть его в список нельзя.',
      ),
    ).toBeTruthy();
    expect(http.countOf('POST /service-reply-mail/letters/:id/discard')).toBe(0);
    const confirm = screen.getAllByRole('button', { name: 'Отбросить' }).at(-1)!;
    fireEvent.click(confirm);

    await waitFor(() =>
      expect(http.countOf('POST /service-reply-mail/letters/:id/discard')).toBe(1),
    );
    expect(http.lastCall('POST /service-reply-mail/letters/:id/discard')?.body).toEqual({});
    expect(await screen.findByText('Письмо отброшено')).toBeTruthy();
  });
});
