import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import type { ServiceRequestDto } from '@technic/contracts';
import { json, mockHttp, type HttpMock } from './http';
import { renderWithUser } from './render';
import { serviceOperator, serviceRequest } from './factories/service';
import { ServiceCompleteModal } from '../src/features/service-complete/ui/ServiceCompleteModal';

/**
 * A refused close-works click names the field, not a toast (ADR 0094, Q7).
 *
 * Each check is a rule of the field at fault: the reason stands under that field, every fault is
 * raised by one click, the wrapper gets the flash class, and nothing reaches the server. After
 * ADR 0257 (section 3) the only checked fields are the lines of consumables: the estimate rows, the
 * discount and the total left the window with the estimate circle, and their cases left with them.
 */

const ROUTE = 'PATCH /service-requests/:id/complete';

function renderComplete(request: ServiceRequestDto): HttpMock {
  const http = mockHttp({ [ROUTE]: () => json(request) });
  renderWithUser(<ServiceCompleteModal request={request} onClose={() => {}} />, {
    user: serviceOperator(),
  });
  return http;
}

/** The reason drawn by the `Form.Item` that holds the element, or `null` when it has none. */
function errorAt(element: Element): string | null {
  return (
    element.closest('.ant-form-item')?.querySelector('.ant-form-item-explain-error')?.textContent ??
    null
  );
}

const field = (label: string) => screen.getByLabelText(label);
const close = () => fireEvent.click(screen.getByRole('button', { name: 'Закрыть работы' }));
const toast = () => document.querySelector('.ant-message-notice');
const flashed = () => document.querySelector('.form-blockers--a, .form-blockers--b');

describe('close works: a refusal marks the field at fault', () => {
  it('a consumable line issued short without a reason is marked on its line', async () => {
    const http = renderComplete(
      serviceRequest({
        kind: 'consumable',
        status: 'in_work',
        consumables: [
          {
            id: 'src-1',
            consumableId: 'oec-1',
            code: 'Д0000093569',
            name: 'Тонер Ricoh 201',
            color: null,
            requestedQuantity: 2,
            issuedQuantity: null,
            issueNote: '',
          },
        ],
      }),
    );
    const issued = await screen.findByLabelText('Выдано: Тонер Ricoh 201');

    fireEvent.change(issued, { target: { value: '1' } });
    close();

    await waitFor(() =>
      expect(errorAt(field('Причина расхождения: Тонер Ricoh 201'))).toMatch(
        /^Тонер Ricoh 201: Объясните, почему выдали меньше/,
      ),
    );
    expect(flashed()).not.toBeNull();
    expect(toast()).toBeNull();
    expect(http.countOf(ROUTE)).toBe(0);
  });
});
