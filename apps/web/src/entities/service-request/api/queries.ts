import { QUERY_PROFILE } from '@shared/config';
import { queryOptions } from '@tanstack/react-query';
import { apiFetch } from '@shared/api';
import { serviceExecutorKeys } from './keys';
import { serviceRequestKeys } from './keys';
import { serviceRequestsApi } from './serviceRequestsApi';

export const serviceWaitingCountQuery = () =>
  queryOptions({
    ...QUERY_PROFILE.SIGNAL,
    queryKey: serviceRequestKeys.waitingCount(),
    queryFn: () => serviceRequestsApi.waitingCount(),
  });

export const serviceChatUnreadCountQuery = () =>
  queryOptions({
    ...QUERY_PROFILE.SIGNAL,
    queryKey: serviceRequestKeys.chatUnreadCount(),
    queryFn: () => serviceRequestsApi.chatUnreadCount(),
  });

/**
 * Rows under the bell (ADR 0255). The LIVE profile on purpose, not SIGNAL: the list is read when
 * the dropdown is opened by a person, never kept warm in the background — the number on the bell is
 * what the 45-second poll keeps current, and ten seconds of staleness on a list that is opened by
 * hand is below the poll's own granularity.
 */
export const serviceChatUnreadListQuery = () =>
  queryOptions({
    queryKey: serviceRequestKeys.chatUnreadList(),
    queryFn: () => serviceRequestsApi.chatUnreadList(),
    // The shell owns this read (the bell lives in the layout): switching a section tab must not
    // refresh it, only the dropdown's own mount does.
    meta: { sectionTabRefresh: false },
  });

/**
 * Кандидаты в поимённые исполнители ЭТОЙ заявки — своей ручкой модуля, а не отбором из списка
 * учёток.
 *
 * `GET /users` закрыт правом `users.manage`, которого нет ни у «Ведения», ни у ИТ-службы: поле
 * выбора заполнялось бы только у администратора портала, а у того, кто заявки и распределяет,
 * оставалось бы пустым. Ручка модуля закрыта тем самым правом, которым назначают
 * (`serviceRequests.assign`), и отбирает держателей `serviceRequests.execute` по **эффективным**
 * правам — то есть с гейтом совместимости набора с ролью.
 *
 * Заявка в запросе обязательна (план аудита исполнителей, Р7): сервер отвечает не «кого вообще
 * можно назначить», а «кто сможет работать по ЭТОЙ заявке», — тем же предикатом, которым
 * пригодность проверяет само назначение. Список поэтому и не предлагает «мёртвых» кандидатов:
 * решает это сервер, а не окно.
 */
export const serviceExecutorCandidatesQuery = (requestId: string) =>
  queryOptions({
    queryKey: serviceExecutorKeys.options(requestId),
    queryFn: () =>
      apiFetch<{ items: { id: string; fullName: string }[] }>(
        `/service-requests/executor-candidates?requestId=${requestId}`,
      ),
    select: (r) => r.items.map((u) => ({ value: u.id, label: u.fullName })),
  });
