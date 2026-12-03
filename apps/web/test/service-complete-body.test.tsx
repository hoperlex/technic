import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import dayjs from 'dayjs';
import type { ServiceRequestConsumableDto, ServiceRequestDto } from '@technic/contracts';
import { json, mockHttp } from './http';
import { renderWithUser } from './render';
import { SERVICE_COUNTERPARTY, serviceOperator, serviceRequest } from './factories/service';
import { ServiceCompleteModal } from '../src/features/service-complete/ui/ServiceCompleteModal';

/**
 * The close-works window sends the same bytes for the same input, whatever holds its state.
 *
 * The request body is compared as the raw string that left `fetch`, not as a parsed object: key
 * order, a dropped `consumables` key and trimmed text are all part of what the server receives, and
 * a deep-equal on parsed JSON would miss the first two.
 *
 * One case per mode of the window (ADR 0257, section 3): a repair (a date and words), consumables
 * from our own shelf (the fact of every line), consumables of a contractor (no lines). The cases
 * of the former window — rows, the act discount, the document-format revision, the forced closing
 * without a document — are gone with the estimate circle and the closing-document bar.
 */

const ROUTE = 'PATCH /service-requests/:id/complete';
const TODAY = () => dayjs().format('YYYY-MM-DD');

/** A repair of a contractor that still carries the rows of an old estimate: they are history. */
function repairRequest(over: Partial<ServiceRequestDto> = {}): ServiceRequestDto {
  return serviceRequest({
    status: 'in_work',
    service: { ...SERVICE_COUNTERPARTY },
    estimateRevision: 1,
    estimateFormat: 'items',
    estimatedTotalAmount: 2100,
    items: [
      {
        id: 'sri-1',
        kind: 'part',
        name: 'Ролик подачи',
        quantity: 2,
        unitPrice: 900,
        amount: 1800,
        performed: null,
        actualQuantity: null,
        actualAmount: null,
        warrantyMonths: 6,
        warrantyUntil: null,
        warrantyUntilManual: false,
      },
    ],
    ...over,
  });
}

function consumableLine(over: Partial<ServiceRequestConsumableDto>): ServiceRequestConsumableDto {
  return {
    id: 'src-1',
    consumableId: 'oec-1',
    code: 'Д0000093569',
    name: 'Тонер Ricoh 201',
    color: null,
    requestedQuantity: 2,
    issuedQuantity: null,
    issueNote: '',
    ...over,
  };
}

/** Renders the window and records every raw body sent to the close-works route. */
function renderComplete(request: ServiceRequestDto): string[] {
  mockHttp({ [ROUTE]: () => json(request) });
  const raw: string[] = [];
  const routed = globalThis.fetch;
  // Wrapped after `mockHttp`: the mock parses the body, and the parsed copy no longer shows the
  // key order or an omitted key. `test/setup.ts` restores the real fetch after the test.
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (init?.method === 'PATCH' && url.endsWith('/complete') && typeof init.body === 'string') {
      raw.push(init.body);
    }
    return routed(input, init);
  }) as typeof globalThis.fetch;
  renderWithUser(<ServiceCompleteModal request={request} onClose={() => {}} />, {
    user: serviceOperator(),
  });
  return raw;
}

async function submit(raw: string[]): Promise<string> {
  fireEvent.click(screen.getByRole('button', { name: 'Закрыть работы' }));
  await waitFor(() => expect(raw).toHaveLength(1));
  return raw[0]!;
}

/** A date is typed and confirmed with Enter: the calendar does not open by mouse in jsdom. */
function typeDate(input: HTMLElement, text: string): void {
  fireEvent.mouseDown(input);
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', charCode: 13 });
}

const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;

describe('close-works body: a repair', () => {
  it('a date typed in and trimmed words; the rows of an old estimate are not sent', async () => {
    const raw = renderComplete(repairRequest());
    await screen.findByLabelText('Что сделали');

    typeDate(field('Дата выполнения'), '05.10.2026');
    fireEvent.change(field('Что сделали'), { target: { value: '  заменили ролик подачи  ' } });

    expect(await submit(raw)).toBe(
      '{"completedOn":"2026-10-05","items":[],"adjustmentReason":"",' +
        '"comment":"заменили ролик подачи","version":3}',
    );
  });

  it.each([
    ['without a contractor', null],
    ['with a contractor', { ...SERVICE_COUNTERPARTY }],
  ])('the defaults: today and no words, %s', async (_name, service) => {
    const raw = renderComplete(repairRequest({ service }));
    await screen.findByLabelText('Что сделали');
    expect(await submit(raw)).toBe(
      `{"completedOn":"${TODAY()}","items":[],"adjustmentReason":"","comment":"","version":3}`,
    );
  });

  it('draws no estimate rows, no discount, no total and no override of a document', async () => {
    renderComplete(repairRequest());
    await screen.findByLabelText('Что сделали');
    expect(screen.queryByLabelText(/^Фактическое количество/)).toBeNull();
    expect(screen.queryByLabelText('Скидка по акту')).toBeNull();
    expect(screen.queryByText(/Итого по акту/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Закрыть без документа' })).toBeNull();
  });
});

describe('close-works body: the other modes', () => {
  it('consumables: the fact of every line, an untouched one included', async () => {
    const raw = renderComplete(
      serviceRequest({
        kind: 'consumable',
        status: 'in_work',
        consumables: [
          consumableLine({}),
          consumableLine({ id: 'src-2', requestedQuantity: 1, issuedQuantity: 1 }),
        ],
      }),
    );
    const issued = await screen.findAllByLabelText(/^Выдано: /);
    const notes = screen.getAllByLabelText(/^Причина расхождения: /);

    fireEvent.change(issued[0]!, { target: { value: '1' } });
    fireEvent.change(notes[0]!, { target: { value: '  на складе был один  ' } });

    expect(await submit(raw)).toBe(
      `{"completedOn":"${TODAY()}","items":[],"consumables":[` +
        '{"id":"src-1","issuedQuantity":1,"issueNote":"на складе был один"},' +
        '{"id":"src-2","issuedQuantity":1,"issueNote":""}' +
        '],"adjustmentReason":"","comment":"","version":3}',
    );
  });

  it('consumables with a contractor on the request: no lines and no `consumables` key (Р8)', async () => {
    // The warehouse does not move on a contractor's request (workflow-fixes plan Р8): the window
    // asks for a date and words only, and the issue rows the server would refuse are not drawn —
    // even when the card still carries a composition row (the contractor's own card has none).
    const raw = renderComplete(
      serviceRequest({
        kind: 'consumable',
        status: 'in_work',
        service: { ...SERVICE_COUNTERPARTY },
        consumables: [consumableLine({})],
      }),
    );
    await screen.findByText('Расходники привозит подрядчик');
    expect(screen.queryByLabelText(/^Выдано: /)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Перевести в «Решена»' }));
    await waitFor(() => expect(raw).toHaveLength(1));
    expect(raw[0]).toBe(
      `{"completedOn":"${TODAY()}","items":[],"adjustmentReason":"","comment":"","version":3}`,
    );
  });
});
