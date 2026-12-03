import { describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import type { ServiceRequestDto } from '@technic/contracts';
import { json, mockHttp, type HttpMock, type RouteMap } from './http';
import { renderWithUser } from './render';
import { serviceOperator, serviceRequest } from './factories/service';
import { ServiceAcceptModal } from '../src/features/service-accept/ui/ServiceAcceptModal';

/**
 * The acceptance window without paper (ADR 0257, section 3).
 *
 * It used to carry the closing-document bar of the acceptance (Р112, Р120): a warning «работа
 * предъявлена без бумаги», a closing-document upload, and its own copy of the request refreshed by
 * the upload's answer. The bar left the cycle in section 2 and the contractor no longer uploads,
 * so the window is two answers to one closed request — accept, or send back for rework — and the
 * cases below pin what it must NOT bring back, then what it sends.
 */

/** «Ожидает приёмки»: работы закрыты, ни одного документа к заявке не подшито. */
const CLOSED = serviceRequest({
  status: 'done',
  version: 6,
  service: { id: 'cp-1', name: 'КопиЛайт' },
  files: [],
});

function renderAccept(
  mode: 'accept' | 'rework',
  routes: RouteMap = {},
  request: ServiceRequestDto = CLOSED,
): { http: HttpMock; onClose: ReturnType<typeof vi.fn> } {
  const http = mockHttp(routes);
  const onClose = vi.fn();
  renderWithUser(<ServiceAcceptModal request={request} mode={mode} onClose={onClose} />, {
    user: serviceOperator(),
  });
  return { http, onClose };
}

const acceptButton = () => screen.getByRole('button', { name: 'Принять' }) as HTMLButtonElement;

describe('приёмка не просит бумаги', () => {
  it('без единого документа кнопка активна, плашки и загрузчика нет', async () => {
    renderAccept('accept');
    await screen.findByText('Работы закрыты');

    expect(acceptButton().disabled).toBe(false);
    // No warning about the missing paper, no upload zone: nobody owes a closing document.
    expect(screen.queryByText(/Нужен один из документов/)).toBeNull();
    expect(screen.queryByText(/без бумаги/)).toBeNull();
    expect(document.querySelector('input[type="file"]')).toBeNull();
    // The old line named a sum the closing no longer has.
    expect(screen.queryByText(/Предъявлено/)).toBeNull();
  });

  it('возврат на доработку тоже без загрузчика, красной кнопкой', async () => {
    renderAccept('rework');
    await screen.findByText('Факт закрытия будет стёрт');

    const button = screen.getByRole('button', { name: 'Вернуть на доработку' });
    expect(button.className).toMatch(/danger/);
    expect(document.querySelector('input[type="file"]')).toBeNull();
  });

  it.each([
    ['подрядчика', CLOSED],
    ['своего исполнителя', serviceRequest({ status: 'done', version: 6, service: null })],
  ] as const)(
    'возврат на доработку у заявки %s обещает возврат в работу, а не чьё-то действие',
    async (_kind, request) => {
      renderAccept('rework', {}, request);
      await screen.findByText('Факт закрытия будет стёрт');

      // A contractor does not close works in the portal: it is «Ведение» who resolves such a
      // request again, so the sentence names what happens to the request and not who closes it.
      expect(screen.getByText(/заявка вернётся в работу/)).toBeDefined();
      expect(screen.queryByText(/исполнитель закроет работы заново/)).toBeNull();
    },
  );
});

describe('что уходит на сервер', () => {
  it('приёмка: комментарий и версия заявки из пропа', async () => {
    const accepted = vi.fn();
    const { onClose } = renderAccept('accept', {
      'PATCH /service-requests/:id/accept': ({ body }) => {
        accepted(body);
        return json(serviceRequest({ ...CLOSED, status: 'accepted' }));
      },
    });
    await screen.findByText('Работы закрыты');

    fireEvent.change(screen.getByLabelText('Комментарий'), { target: { value: '  принято  ' } });
    fireEvent.click(acceptButton());

    await waitFor(() => expect(accepted).toHaveBeenCalledTimes(1));
    expect(accepted.mock.calls[0]![0]).toEqual({ comment: 'принято', version: 6 });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('возврат: без причины не уходит и помечает поле, с причиной — с версией', async () => {
    const reworked = vi.fn();
    const { http } = renderAccept('rework', {
      'PATCH /service-requests/:id/rework': ({ body }) => {
        reworked(body);
        return json(serviceRequest({ ...CLOSED, status: 'in_work' }));
      },
    });
    await screen.findByText('Факт закрытия будет стёрт');

    fireEvent.click(screen.getByRole('button', { name: 'Вернуть на доработку' }));
    expect(await screen.findByText('Укажите, что доделать')).toBeDefined();
    expect(http.countOf('PATCH /service-requests/:id/rework')).toBe(0);

    fireEvent.change(screen.getByLabelText('Что доделать'), { target: { value: 'не печатает' } });
    fireEvent.click(screen.getByRole('button', { name: 'Вернуть на доработку' }));

    await waitFor(() => expect(reworked).toHaveBeenCalledTimes(1));
    expect(reworked.mock.calls[0]![0]).toEqual({ reason: 'не печатает', version: 6 });
  });
});
