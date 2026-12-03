import { Collapse, Space, Table, Tag, Typography, type TableColumnsType } from 'antd';
import {
  serviceEstimateExemptionOutcomeLabels,
  type ServiceRequestDto,
  type ServiceRequestItemDto,
} from '@technic/contracts';
import { formatDate, formatDateTime, formatMoney } from '@shared/lib';
import { ViewFields, type ViewField } from '@shared/ui';

/**
 * An amount the system does not know yet, in words and not as a zero. A document submission
 * (`estimateFormat === 'document'`) has the invoice attached and no rows: the server writes
 * `NULL` for its sums, and «0,00 ₽» would state that the works were free.
 */
const UNKNOWN_AMOUNT = 'не разобрана';

/**
 * Whether the request carries the money of the retired estimate circle. NOT «has a completion»:
 * since ADR 0257 every closed request has `completion` with its date, and the completion of a new
 * one carries no sum, no discount and no reason — a block drawn by the bare object would appear on
 * every request the operator resolves and would say nothing about it.
 */
function carriesOldEstimate(request: ServiceRequestDto): boolean {
  const completion = request.completion;
  return (
    request.items.length > 0 ||
    request.approval !== null ||
    request.estimatedTotalAmount !== null ||
    (completion !== null &&
      (completion.totalAmount !== null ||
        completion.adjustmentAmount !== null ||
        completion.adjustmentReason !== ''))
  );
}

function itemColumns(showFact: boolean): TableColumnsType<ServiceRequestItemDto> {
  return [
    {
      key: 'name',
      title: 'Наименование',
      dataIndex: 'name',
      // Line breaks are part of the value: a free estimate put the contractor's whole list of
      // positions into one name, and glued into one line it is unreadable where money was agreed.
      render: (name: string) => (
        <Typography.Text style={{ whiteSpace: 'pre-line', wordBreak: 'break-word' }}>
          {name}
        </Typography.Text>
      ),
    },
    { key: 'quantity', title: 'Кол-во', dataIndex: 'quantity', width: 80, align: 'right' },
    {
      key: 'unitPrice',
      title: 'Цена',
      width: 120,
      align: 'right',
      render: (_v, item) => formatMoney(item.unitPrice),
    },
    {
      key: 'amount',
      title: 'Сумма',
      width: 130,
      align: 'right',
      render: (_v, item) => formatMoney(item.amount),
    },
    ...(showFact
      ? ([
          {
            key: 'performed',
            title: 'Выполнено',
            width: 100,
            render: (_v: unknown, item: ServiceRequestItemDto) =>
              item.performed === null ? '—' : item.performed ? <Tag color="green">да</Tag> : 'нет',
          },
          {
            key: 'actualAmount',
            title: 'Факт, сумма',
            width: 130,
            align: 'right' as const,
            render: (_v: unknown, item: ServiceRequestItemDto) => formatMoney(item.actualAmount),
          },
        ] as TableColumnsType<ServiceRequestItemDto>)
      : []),
  ];
}

function summaryFields(request: ServiceRequestDto): ViewField[] {
  const { approval, completion, exemption } = request;
  const document = request.estimateFormat === 'document';
  const fields: ViewField[] = [];

  if (approval) {
    fields.push({
      key: 'approval',
      label: 'Согласование',
      full: true,
      // An automatic acceptance has no signer (`byName` is empty by the database pair): the line
      // says so in words, a dash in the place of a name would read as a lost record.
      children:
        approval.source === 'auto'
          ? `Принята автоматически, без подписи · ревизия ${approval.revision} · ${formatDateTime(approval.at)}`
          : `Согласована ревизия ${approval.revision} · ${approval.byName || '—'} · ${formatDateTime(approval.at)}`,
    });
  } else if (request.items.length > 0 || request.estimatedTotalAmount !== null) {
    fields.push({ key: 'approval', label: 'Согласование', full: true, children: 'не было' });
  }

  // Printed with its revision, not filtered to the current one: a read-only record names the
  // revision it belongs to, and nothing here can be mistaken for a live ground of the work.
  if (exemption?.outcome === 'applied') {
    fields.push({
      key: 'exemption',
      label: 'Освобождение',
      full: true,
      children: [
        `${serviceEstimateExemptionOutcomeLabels.applied} · ревизия ${exemption.revision}`,
        `заявил ${exemption.byName || '—'} · ${formatDateTime(exemption.at)}`,
        exemption.note,
      ]
        .filter(Boolean)
        .join(' · '),
    });
  }

  if (request.estimatedTotalAmount !== null || document) {
    fields.push({
      key: 'estimated',
      label: 'По объёму работ',
      children:
        request.estimatedTotalAmount === null
          ? UNKNOWN_AMOUNT
          : formatMoney(request.estimatedTotalAmount),
    });
  }

  if (completion) {
    // `null` is «unknown» only for a document revision. For an estimate closed after ADR 0257 it
    // is «no total was written», and the line is absent rather than reading «не разобрана».
    if (completion.totalAmount !== null || document) {
      fields.push({
        key: 'total',
        label: 'По акту',
        children:
          completion.totalAmount === null ? UNKNOWN_AMOUNT : formatMoney(completion.totalAmount),
      });
    }
    const discount = completion.adjustmentAmount !== null && completion.adjustmentAmount !== 0;
    if (discount || completion.adjustmentReason) {
      fields.push({
        key: 'discount',
        label: 'Скидка по акту',
        full: true,
        children: [
          discount ? formatMoney(completion.adjustmentAmount) : '',
          completion.adjustmentReason,
        ]
          .filter(Boolean)
          .join(' · '),
      });
    }
    fields.push({
      key: 'completedAt',
      label: 'Работы закрыты',
      children: formatDate(completion.completedAt),
    });
  }

  return fields;
}

/**
 * The estimate and the act of a request that went through the retired estimate circle, read-only,
 * inside the «Заявка» tab (ADR 0257, section 3, decision 1; the owner's decision of 03.12.2026).
 *
 * The «Объём работ» tab left with the circle, and with it the only place where the old requests
 * showed who agreed their price, what the price was and what the act came to — the questions a
 * finance reader still asks of a closed request. The server keeps sending all of it
 * (`ServiceRequestDto`), so this block only reads it: no input, no button, no request of its own.
 *
 * The audience is read from the response, not recomputed: the requester's response has the money
 * fields cut by the server, and the block would be empty for him anyway. It is not drawn for him
 * at all, so a request that carries no money for him does not get an empty heading.
 *
 * The rows are collapsed: for the reader of a closed request the totals answer the question, and a
 * table of a dozen rows under the fields pushes the tab's own content out of the first screen.
 */
export function ServiceRequestEstimateSummary({ request }: { request: ServiceRequestDto }) {
  if (request.audience !== 'finance' || !carriesOldEstimate(request)) return null;

  const showFact = request.items.some((item) => item.performed !== null);

  return (
    <Space orientation="vertical" size={8} style={{ width: '100%', marginTop: 16 }}>
      <div>
        <Typography.Text strong>Объём работ и акт</Typography.Text>
        <br />
        <Typography.Text type="secondary">
          Данные до перехода на ручное ведение заявок. Только для чтения.
        </Typography.Text>
      </div>
      <ViewFields items={summaryFields(request)} />
      {request.items.length > 0 && (
        <Collapse
          size="small"
          items={[
            {
              key: 'rows',
              label: `Строки объёма работ (${request.items.length})`,
              children: (
                <Table<ServiceRequestItemDto>
                  size="small"
                  rowKey="id"
                  pagination={false}
                  columns={itemColumns(showFact)}
                  dataSource={request.items}
                  scroll={{ x: showFact ? 760 : 560 }}
                />
              ),
            },
          ]}
        />
      )}
    </Space>
  );
}
