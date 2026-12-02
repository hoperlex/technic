import { Tag, Tooltip } from 'antd';
import {
  serviceRequestStatusColors,
  serviceRequestStatusLabels,
  type ServiceRequestDto,
} from '@technic/contracts';
import { serviceRequestDisplayStatusOf } from '../model/displayStatus';
import { statusAgeLabel } from '../model/waiting';

/**
 * The status of a service request as one tag. Labels and colours come from contracts: the server
 * shows the same ones in the history and in letters, and a mismatch would mean «Ожидает приёмки» in
 * the list and in the letter are called differently. The labels of the dead statuses «Смета на
 * согласовании» and the stored «Назначена» (Р1) come from there too: no request is in them, but the
 * history feed shows them — the «Новая → Назначена» row of 20.08 is true — which is why the tag keeps
 * no list of statuses of its own.
 *
 * The tag reads the **request**, not a ready status, and this is not a convenience: «Назначена» is no
 * stored status but the word for a `new` request that has executors (ADR 0252,
 * `serviceRequestDisplayStatusOf`). Were the tag to take a status, every place that shows it would
 * have to remember to derive it — and the first one to forget would call an assigned request «Новая»
 * next to a filter that names it otherwise.
 *
 * The wait age is appended to the tag (Р36) instead of being a separate column in every list:
 * «В работе · 9 дней» is one fact and is read as one. A separate, sortable age column exists in the
 * list anyway; the tag carries the age where people look at the status.
 */
export function ServiceStatusTag({
  request,
  statusChangedAt,
}: {
  /** Status and executors: the word is derived from them. Any row with these fields will do. */
  request: Pick<ServiceRequestDto, 'status' | 'service' | 'executors'>;
  /** Absent — the tag has no age: the card shows its own «в статусе с …» line beside it. */
  statusChangedAt?: string;
}) {
  const status = serviceRequestDisplayStatusOf(request);
  const tag = (
    <Tag color={serviceRequestStatusColors[status]} style={{ marginInlineEnd: 0 }}>
      {serviceRequestStatusLabels[status]}
      {statusChangedAt ? ` · ${statusAgeLabel(statusChangedAt)}` : ''}
    </Tag>
  );
  if (!statusChangedAt) return tag;
  // Not «how long it has stood in this status»: since Р4 the column resets when the party being
  // waited for changes, not the status — a submitted estimate or a request handed to another
  // executor keeps its status but starts the wait anew. The hint must name what is shown.
  return <Tooltip title="Сколько заявка ждёт того, за кем сейчас ход">{tag}</Tooltip>;
}
