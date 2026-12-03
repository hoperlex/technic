import { describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import type { AuthUser, ServiceRequestDto } from '@technic/contracts';
import { serviceRequestKeys } from '@entities/service-request';
import { ServiceResolveModal } from '@features/service-resolve';
import { json, mockHttp, type HttpMock, type RouteMap } from './http';
import { renderWithUser } from './render';
import { MOBILE_VIEWPORT } from './viewport';
import { primeCarriers } from './carrierRefresh';
import { assignedServiceRequest, serviceOperator, serviceRequest } from './factories/service';

/**
 * «Решена» by hand: one reason, no completion window (ADR 0257, section 3).
 *
 * What is checked is what drifts silently. The window replaced a dialog the old portal never had,
 * so the content must stay exactly one required field: a date or a comment here would bring the
 * executor's closing window back through the operator's door. The body is `{ reason, version }` and
 * nothing else — the door is strict and answers 400 to anything further. The reason follows the
 * door's schema (three characters at least, a thousand at most): a field that accepted what the
 * door refuses would lose the sentence to a toast. The refusals are the server's own words, and a
 * stale version gets a sentence that says what to do.
 */

const OPERATOR: AuthUser = serviceOperator();
const ROUTE = 'PATCH /service-requests/:id/resolve';

/** A repair in work with a version that is not the default one: the body must carry it. */
const REQUEST = assignedServiceRequest({ status: 'in_work', version: 4 });

function renderResolve(
  request: ServiceRequestDto = REQUEST,
  routes: RouteMap = {},
  options: { mobile?: boolean } = {},
): {
  http: HttpMock;
  onClose: () => void;
  queryClient: ReturnType<typeof renderWithUser>['queryClient'];
} {
  const http = mockHttp({
    [ROUTE]: () => json({ request: serviceRequest({ status: 'done' }), mail: 'queued' }),
    ...routes,
  });
  const onClose = vi.fn();
  const { queryClient } = renderWithUser(
    <ServiceResolveModal request={request} onClose={onClose} />,
    {
      user: OPERATOR,
      viewport: options.mobile ? MOBILE_VIEWPORT : undefined,
    },
  );
  return { http, onClose, queryClient };
}

/** The reason under the field: drawn by the `Form.Item`, not by a toast (ADR 0094). */
function fieldError(): string | null {
  const label = screen.getByLabelText('Причина');
  return (
    label.closest('.ant-form-item')?.querySelector('.ant-form-item-explain-error')?.textContent ??
    null
  );
}

const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Решена' }));
const type = (text: string) =>
  fireEvent.change(screen.getByLabelText('Причина'), { target: { value: text } });
const toasts = () =>
  [...document.querySelectorAll('.ant-message-notice')].map((el) => el.textContent ?? '');

describe('одно обязательное поле', () => {
  it('в окне только причина: ни даты, ни комментария, ни документа', async () => {
    renderResolve();
    await screen.findByLabelText('Причина');

    expect(screen.queryByLabelText('Дата выполнения')).toBeNull();
    expect(screen.queryByLabelText('Что сделали')).toBeNull();
    expect(screen.queryByLabelText('Комментарий')).toBeNull();
    expect(document.querySelectorAll('textarea')).toHaveLength(1);
    expect(screen.getByText('Решена: СО-14')).toBeDefined();
  });

  it('пустая причина помечает поле, а на сервер ничего не уходит', async () => {
    const { http } = renderResolve();
    await screen.findByLabelText('Причина');

    submit();

    await waitFor(() => expect(fieldError()).toBe('Укажите причину'));
    expect(http.countOf(ROUTE)).toBe(0);
    expect(toasts()).toEqual([]);
  });

  it('две буквы — это ещё не причина: порог тот же, что у двери (три символа)', async () => {
    const { http } = renderResolve();
    await screen.findByLabelText('Причина');

    type('ок');
    submit();

    await waitFor(() => expect(fieldError()).toBe('Укажите причину'));
    expect(http.countOf(ROUTE)).toBe(0);
  });

  it('пробелы не причина: поле обрезается так же, как схема двери', async () => {
    const { http } = renderResolve();
    await screen.findByLabelText('Причина');

    type('      ');
    submit();

    await waitFor(() => expect(fieldError()).toBe('Укажите причину'));
    expect(http.countOf(ROUTE)).toBe(0);
  });

  it('длиннее тысячи знаков поле не принимает: потолок схемы двери', async () => {
    renderResolve();
    const field = (await screen.findByLabelText('Причина')) as HTMLTextAreaElement;

    expect(field.maxLength).toBe(1000);
  });
});

describe('тело запроса и исход', () => {
  it('уходит ровно { reason, version } с обрезанной причиной, окно закрывается', async () => {
    const { http, onClose } = renderResolve();
    await screen.findByLabelText('Причина');

    type('  работы выполнены, акт пришёл по почте  ');
    submit();

    await waitFor(() => expect(http.countOf(ROUTE)).toBe(1));
    // Strict door: nothing but these two keys may leave, in this order.
    expect(JSON.stringify(http.lastCall(ROUTE)?.body)).toBe(
      '{"reason":"работы выполнены, акт пришёл по почте","version":4}',
    );
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('Заявка решена')).toBeDefined();
  });

  it('гасит кэш заявок: список и карточка перечитывают статус', async () => {
    const { http, queryClient } = renderResolve();
    const carriers = [serviceRequestKeys.detail(REQUEST.id)];
    primeCarriers(queryClient, carriers);
    await screen.findByLabelText('Причина');

    type('решено вручную');
    submit();

    await waitFor(() => expect(http.countOf(ROUTE)).toBe(1));
    await waitFor(() => expect(queryClient.getQueryState(carriers[0]!)?.isInvalidated).toBe(true));
  });

  it('письмо о закрытии, которое не ушло, называется: служба и заявитель читают почту', async () => {
    renderResolve(REQUEST, {
      [ROUTE]: () => json({ request: serviceRequest({ status: 'done' }), mail: 'no_recipients' }),
    });
    await screen.findByLabelText('Причина');

    type('решено вручную');
    submit();

    await waitFor(() => expect(toasts().some((text) => text.includes('Заявка решена'))).toBe(true));
    await waitFor(() => expect(toasts().length).toBeGreaterThan(1));
  });
});

describe('отказы сервера — его словами, окно остаётся', () => {
  it.each([
    [403, 'forbidden', 'Это шаг ведущего заявку'],
    [422, 'invalid_state', 'Заявку уже решили или закрыли'],
  ])(
    '%s: текст сервера в тосте, окно не закрывается, причина на месте',
    async (status, code, text) => {
      const { http, onClose } = renderResolve(REQUEST, {
        [ROUTE]: () => json({ code, message: text }, status),
      });
      await screen.findByLabelText('Причина');

      type('решено вручную');
      submit();

      expect(await screen.findByText(text)).toBeDefined();
      expect(http.countOf(ROUTE)).toBe(1);
      expect(onClose).not.toHaveBeenCalled();
      expect((screen.getByLabelText('Причина') as HTMLTextAreaElement).value).toBe(
        'решено вручную',
      );
    },
  );

  it('409: сказано, что делать, а не «конфликт версий»', async () => {
    const { onClose } = renderResolve(REQUEST, {
      [ROUTE]: () => json({ code: 'version_conflict', message: 'Конфликт версий' }, 409),
    });
    await screen.findByLabelText('Причина');

    type('решено вручную');
    submit();

    expect(
      await screen.findByText('Заявку изменили в другом окне — обновите данные и повторите'),
    ).toBeDefined();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('что окно говорит до нажатия', () => {
  it('расходники со своего склада: сказано, что склад не списывается', async () => {
    renderResolve(
      serviceRequest({ kind: 'consumable', status: 'in_work', service: null, version: 4 }),
    );

    expect(
      await screen.findByText(/Расходники со склада этим закрытием не списываются/),
    ).toBeDefined();
  });

  it('ремонт: про склад ни слова', async () => {
    renderResolve();
    await screen.findByText('Заявка перейдёт в «Решена» без окна закрытия');

    expect(screen.queryByText(/со склада/)).toBeNull();
  });
});

describe('на телефоне — шитом снизу', () => {
  it('то же окно открывается ящиком, поле одно, тело то же', async () => {
    const { http } = renderResolve(REQUEST, {}, { mobile: true });
    await screen.findByLabelText('Причина');

    // The sheet: a drawer from the bottom, titled like the desktop window.
    const titles = [...document.querySelectorAll('.ant-drawer-title')].map((el) => el.textContent);
    expect(titles).toContain('Решена: СО-14');
    expect(document.querySelectorAll('textarea')).toHaveLength(1);

    type('решено вручную');
    submit();

    await waitFor(() => expect(http.countOf(ROUTE)).toBe(1));
    expect(JSON.stringify(http.lastCall(ROUTE)?.body)).toBe(
      '{"reason":"решено вручную","version":4}',
    );
  });
});
