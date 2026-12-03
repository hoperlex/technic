import { describe, expect, it } from 'vitest';
import { fireEvent, screen } from '@testing-library/react';
import type { AuthUser, ServiceRequestDto } from '@technic/contracts';
import { json, mockHttp } from './http';
import { renderWithUser } from './render';
import { serviceCustomer, serviceOperator, serviceRequest } from './factories/service';
import { ServiceRequestViewModal } from '../src/pages/service/ServiceRequestViewModal';

/**
 * The read-only summary of the retired estimate circle on the «Заявка» tab (ADR 0257, section 3,
 * decision 1; the owner's decision of 03.12.2026: «Сводка только для чтения»).
 *
 * The fixtures are whole server answers, as in `service-request-audience.test.tsx`: the requester's
 * copy has the money already cut by the server, and the portal reads `audience` from the response.
 * Every «hidden» check stands next to a «shown» one on the same data — a bare absence is green on a
 * screen that shows nothing to anyone.
 */

const SUMMARY_TITLE = 'Объём работ и акт';
const ROW_NAME = 'Ролик подачи';

/** An old request as «Ведение» reads it: signed estimate, the act with a discount, closed. */
const OLD = serviceRequest({
  status: 'accepted',
  audience: 'finance',
  estimateRevision: 2,
  estimatedTotalAmount: 7100,
  approval: {
    by: 'user-5',
    byName: 'Согласующий С. С.',
    at: '2026-08-07T09:30:00.000Z',
    revision: 2,
    source: 'human',
  },
  items: [
    {
      id: 'sri-1',
      kind: 'part',
      name: ROW_NAME,
      quantity: 2,
      unitPrice: 1800,
      amount: 3600,
      performed: true,
      actualQuantity: 2,
      actualAmount: 3600,
      warrantyMonths: null,
      warrantyUntil: null,
      warrantyUntilManual: false,
    },
  ],
  completion: {
    completedAt: '2026-08-14T12:00:00.000Z',
    totalAmount: 6600,
    adjustmentAmount: -500,
    adjustmentReason: 'Часть работ не потребовалась',
  },
});

/** The same request as the server answers the requester: the money fields are cut. */
const OLD_FOR_REQUESTER = serviceRequest({
  ...OLD,
  audience: 'requester',
  estimateRevision: 0,
  estimatedTotalAmount: null,
  approval: null,
  items: [],
  completion: {
    completedAt: '2026-08-14T12:00:00.000Z',
    totalAmount: null,
    adjustmentAmount: null,
    adjustmentReason: '',
  },
});

/**
 * A request resolved after the release: `completion` exists (it carries the date) but has no sum,
 * no discount and no reason. The bare object must not draw the block.
 */
const NEW_RESOLVED = serviceRequest({
  status: 'done',
  audience: 'finance',
  completion: {
    completedAt: '2026-12-03T00:00:00.000Z',
    totalAmount: null,
    adjustmentAmount: null,
    adjustmentReason: '',
  },
});

function renderCard(request: ServiceRequestDto, user: AuthUser = serviceOperator()): void {
  mockHttp({
    'GET /service-requests/:id': () => json(request),
    'GET /service-requests/:id/history': () => json([]),
  });
  renderWithUser(<ServiceRequestViewModal request={request} onClose={() => {}} />, { user });
}

describe('сводка старого объёма работ и акта на вкладке «Заявка»', () => {
  it('«Ведению» по старой заявке: согласование, суммы, скидка с причиной и дата закрытия', async () => {
    renderCard(OLD);

    expect(await screen.findByText(SUMMARY_TITLE)).toBeDefined();
    // The approval line: the revision, who and when (Moscow time).
    expect(
      screen.getByText(/Согласована ревизия 2 · Согласующий С\. С\. · 07\.08\.2026/),
    ).toBeDefined();
    expect(screen.getByText('7 100,00 ₽')).toBeDefined();
    expect(screen.getByText('6 600,00 ₽')).toBeDefined();
    // The discount and its reason in one cell, the closing date as a date.
    expect(screen.getByText(/500,00 ₽ · Часть работ не потребовалась/)).toBeDefined();
    expect(screen.getByText('14.08.2026')).toBeDefined();
    // It is a record, not a menu: not a single button or input in the block, and no new tab.
    expect(screen.queryByRole('tab', { name: 'Объём работ' })).toBeNull();
    expect(screen.getByText(/Только для чтения/)).toBeDefined();
  });

  it('строки скрыты, пока панель не раскрыта; раскрытая показывает таблицу без полей ввода', async () => {
    renderCard(OLD);
    await screen.findByText(SUMMARY_TITLE);

    expect(screen.queryByText(ROW_NAME)).toBeNull();
    fireEvent.click(screen.getByText('Строки объёма работ (1)'));

    expect(await screen.findByText(ROW_NAME)).toBeDefined();
    // Plan and fact sums of the row: the act total above is explained by the fact column.
    expect(screen.getByText('1 800,00 ₽')).toBeDefined();
    expect(screen.getAllByText('3 600,00 ₽')).toHaveLength(2);
    // A scrolling antd table repeats its header for the measuring row, hence `getAll`.
    expect(screen.getAllByText('Выполнено').length).toBeGreaterThan(0);
    const block = screen.getByText(ROW_NAME).closest('.ant-collapse');
    expect(block?.querySelector('input, textarea, button')).toBeNull();
  });

  it('автоматическое согласование названо словами, без имени подписавшего', async () => {
    renderCard(
      serviceRequest({
        ...OLD,
        approval: {
          by: null,
          byName: '',
          at: '2026-08-07T09:30:00.000Z',
          revision: 2,
          source: 'auto',
        },
        exemption: {
          revision: 2,
          by: 'user-7',
          byName: 'Оператор О. О.',
          at: '2026-08-06T09:00:00.000Z',
          note: 'мелкий ремонт на месте',
          outcome: 'applied',
        },
      }),
    );

    expect(await screen.findByText(/Принята автоматически, без подписи · ревизия 2/)).toBeDefined();
    expect(screen.queryByText(/Согласована ревизия/)).toBeNull();
    // The exemption is a separate line with its own author: it is the one who declared, not a signer.
    expect(
      screen.getByText(/Принято без согласования · ревизия 2 · заявил Оператор О\. О\./),
    ).toBeDefined();
    expect(screen.getByText(/мелкий ремонт на месте/)).toBeDefined();
  });

  it('объём работ, поданный счётом: сумма названа «не разобрана», а не нулём', async () => {
    renderCard(
      serviceRequest({
        ...OLD,
        estimateFormat: 'document',
        estimatedTotalAmount: null,
        items: [],
        completion: {
          completedAt: '2026-08-14T12:00:00.000Z',
          totalAmount: null,
          adjustmentAmount: null,
          adjustmentReason: '',
        },
      }),
    );

    await screen.findByText(SUMMARY_TITLE);
    expect(screen.getAllByText('не разобрана')).toHaveLength(2);
    expect(screen.queryByText('0,00 ₽')).toBeNull();
    // No rows, no collapse.
    expect(screen.queryByText(/Строки объёма работ/)).toBeNull();
  });

  it('«Ведению» по заявке без этих данных блока нет — ни у новой, ни у решённой вручную', async () => {
    renderCard(serviceRequest({ audience: 'finance' }));
    await screen.findByRole('tab', { name: 'Заявка' });
    expect(screen.queryByText(SUMMARY_TITLE)).toBeNull();
  });

  it('решённая после выката заявка: дата закрытия без сумм не рисует блок', async () => {
    renderCard(NEW_RESOLVED);
    await screen.findByRole('tab', { name: 'Заявка' });
    expect(screen.queryByText(SUMMARY_TITLE)).toBeNull();
  });

  it('заявителю блока нет, даже если в ответе остались строки (аудитория читается из ответа)', async () => {
    // A server that forgot the cut must not be repaired by markup, and must not be mirrored by it
    // either: the audience decides, not the presence of data.
    renderCard(serviceRequest({ ...OLD, audience: 'requester' }), serviceCustomer());
    await screen.findByRole('tab', { name: 'Заявка' });
    expect(screen.queryByText(SUMMARY_TITLE)).toBeNull();
    expect(screen.queryByText('Строки объёма работ (1)')).toBeNull();
  });

  it('заявителю по ответу с уже вычтенными деньгами блока нет и сумм на экране тоже', async () => {
    renderCard(OLD_FOR_REQUESTER, serviceCustomer());
    await screen.findByRole('tab', { name: 'Заявка' });
    expect(screen.queryByText(SUMMARY_TITLE)).toBeNull();
    expect(screen.queryByText('6 600,00 ₽')).toBeNull();
  });
});
