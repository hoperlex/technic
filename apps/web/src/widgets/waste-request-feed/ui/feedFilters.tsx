import type { ReactNode } from 'react';
import { Button, Tooltip } from 'antd';
import { OPEN_WASTE_STATUSES, requestStatusLabels } from '@technic/contracts';
import { FilterBar } from '@features/filter-bar';
import { DeferredSearchInput, type FilterDefinition } from '@shared/ui';
import type { WasteFilterOptions } from '../model/types';

// Working statuses only (ADR 0135): completed and cancelled requests live in the "История" tab and
// the working endpoint does not return them at all; a filter option that ends in a refusal is
// worse than no option.
const statusOptions = OPEN_WASTE_STATUSES.map((status) => ({
  value: status,
  label: requestStatusLabels[status],
}));

/**
 * The filters both sides draw from one description (ADR 0030, FSD plan §3.3): object, type,
 * status, subject, delivery period and operator.
 */
function stripFilters(options: WasteFilterOptions): FilterDefinition[] {
  return [
    {
      kind: 'select',
      key: 'objectId',
      label: 'Объект',
      // «Все объекты» is a chosen option on the strip, not an empty field (ADR 0262, decision 6): the
      // stand-in '' is the same value in the request, and the sheet does not list it — it clears the
      // field instead.
      value: options.objects.value,
      options: options.objects.options,
      allOption: { value: '', label: 'Все объекты' },
      placeholder: 'Все объекты',
      // The field stays narrow so the strip does not spread, while the opened list is wider: a
      // site caption with its address is longer than any sensible filter, and cut by an ellipsis it
      // stops answering "is this the right site". Popup width is the portal-level rule in the root
      // provider (ADR 0136).
      width: 240,
      clearable: false,
      loading: options.objects.loading,
      onOpen: options.objects.onOpen,
      // With one object the filter is shown but fixed; with several it chooses among the own ones.
      disabled: options.objects.disabled,
      onChange: (value) => options.objects.onChange(value ?? ''),
    },
    {
      kind: 'select',
      key: 'requestType',
      label: 'Тип заявки',
      value: options.values.requestType,
      options: options.types.options,
      onOpen: options.types.onOpen,
      placeholder: 'Все типы заявок',
      width: 190,
      searchable: false,
      onChange: (value) => options.onChange({ requestType: value }),
    },
    {
      kind: 'select',
      key: 'status',
      label: 'Статус',
      value: options.values.status,
      options: statusOptions,
      placeholder: 'Все статусы',
      width: 150,
      searchable: false,
      onChange: (value) => options.onChange({ status: value }),
    },
    {
      kind: 'select',
      // One field over two parameters (a container kind or one type, `subjectFilter`), so it is
      // named after the field rather than after either parameter.
      key: 'subject',
      label: 'Контейнер / машина',
      value: options.subject.value,
      options: options.subject.options,
      loading: options.subject.loading,
      onOpen: options.subject.onOpen,
      placeholder: 'Любой',
      desktopPlaceholder: 'Контейнер / машина',
      width: 200,
      onChange: options.subject.onChange,
    },
    {
      // By delivery date, as in the "История" journal: the list is read by when things were
      // hauled, not when the request was created. Both bounds are optional: "since the start of
      // the month" and "until Friday" are asked as often as a full range. Calendar dates here
      // become inclusive instants in the API parameters.
      kind: 'dateRange',
      key: 'delivery',
      label: 'Период подачи',
      from: options.values.deliveryFrom,
      to: options.values.deliveryTo,
      placeholder: ['Подача с', 'по'],
      width: 250,
      onChange: (deliveryFrom, deliveryTo) => options.onChange({ deliveryFrom, deliveryTo }),
    },
    ...(options.operators
      ? [
          {
            kind: 'select' as const,
            key: 'operatorCounterpartyId',
            label: 'Оператор вывоза',
            value: options.values.operatorCounterpartyId,
            options: options.operators.options,
            placeholder: 'Все операторы',
            width: 200,
            loading: options.operators.loading,
            onOpen: options.operators.onOpen,
            onChange: (value: string | undefined) =>
              options.onChange({ operatorCounterpartyId: value }),
          },
        ]
      : []),
  ];
}

/**
 * The request number: a search field on the desktop, a text filter in the sheet, one description
 * with the two hints: the strip's own wording and the sheet's (ADR 0262, decisions 7 and 15).
 */
function numFilter(options: WasteFilterOptions): Extract<FilterDefinition, { kind: 'text' }> {
  return {
    kind: 'text',
    key: 'num',
    label: '№ заявки',
    value: options.num.text || undefined,
    placeholder: 'Например, М-128',
    desktopPlaceholder: 'Поиск по № заявки',
    onChange: (value) => options.num.onChange(value ?? ''),
  };
}

const TICKET_REVIEW_HINT =
  'Заявки, где талоны ждут человека: не подтверждены, спорны, не прочитаны или расходятся с закрытием';

/**
 * The desktop strip. Two fields stand after the described ones, in the strip's extra slot:
 *
 * - «Требуют разбора» stays a button with its tooltip here and a switch in the sheet — the one
 *   field of the feed described twice (ADR 0262, decision 15): a strip checkbox would lose the
 *   tooltip.
 *   It is the working registry of whoever checks the paper (ADR 0114, Р24), behind its own right
 *   (Р25). A request with no discrepancy at all is still selected while its tickets are
 *   unconfirmed: otherwise a correctly recognised ticket would stay unconfirmed forever, and an
 *   unconfirmed ticket does not reserve its number. The server filter (ticketReview = pending)
 *   selects pending work, not only discrepancies, and the tooltip says exactly that.
 * - The number search follows it in the same slot, not in the strip's `search` slot, which stands
 *   before `extra` and would put the number ahead of the button: the desktop order (button, then
 *   number) wins over the sheet's (ADR 0262, decisions 14 and 15). It applies after a pause, as
 *   before; the strip's text field would fetch a page on every key.
 */
export function WasteRequestFeedFilterBar({ options }: { options: WasteFilterOptions }): ReactNode {
  const num = numFilter(options);
  return (
    <FilterBar
      filters={stripFilters(options)}
      extra={
        <>
          {options.ticketReview && (
            <Tooltip title={TICKET_REVIEW_HINT}>
              <Button
                type={options.values.ticketReview ? 'primary' : 'default'}
                onClick={() =>
                  options.onChange({
                    ticketReview: options.values.ticketReview ? undefined : 'pending',
                  })
                }
              >
                Требуют разбора
              </Button>
            </Tooltip>
          )}
          <DeferredSearchInput
            style={{ width: 160 }}
            allowClear
            placeholder={num.desktopPlaceholder}
            value={options.num.text}
            onChange={(value) => num.onChange(value)}
          />
        </>
      }
    />
  );
}

/** The sheet: the same description, with «Требуют разбора» as a switch before the number. */
export function wasteRequestFeedMobileFilters(options: WasteFilterOptions): FilterDefinition[] {
  return [
    ...stripFilters(options),
    ...(options.ticketReview
      ? [
          {
            kind: 'toggle' as const,
            key: 'ticketReview',
            label: 'Требуют разбора',
            value: options.values.ticketReview === 'pending',
            onChange: (value: boolean) =>
              options.onChange({ ticketReview: value ? 'pending' : undefined }),
          },
        ]
      : []),
    numFilter(options),
  ];
}
