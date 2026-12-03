import { serviceRequestsApi } from '@entities/service-request';
import type { ServiceRequestDto } from '@technic/contracts';

/** Действие, которому нужна причина: окно одно, различаются подписи и сама ручка. */
export interface ReasonPrompt {
  title: string;
  label: string;
  okText: string;
  danger?: boolean;
  success: string;
  submit: (reason: string) => Promise<unknown>;
  /**
   * What the request loses on confirmation (ADR 0161, decision on the loss list). Empty means
   * nothing to lose, and the block is not rendered at all: an empty "will be erased" list reads as
   * not loaded yet rather than "nothing will disappear".
   *
   * The list is built FROM THIS REQUEST, not from the reset matrix in general: promising to remove
   * what the request does not have frightens the user with an invented loss (the same approach as
   * wasteRollbackErases in entities/waste-request, ADR 0135).
   */
  erases?: string[];
}

/** Кто сейчас за заявкой закреплён: подрядчик строкой и поимённые исполнители. */
function assignedNames(request: ServiceRequestDto): string[] {
  return [request.service?.name, ...request.executors.map((e) => e.name)].filter(
    (name): name is string => !!name,
  );
}

/**
 * Что снимает отмена (`serviceResetOnTransition`: исполнители и снимок согласования). Заявка
 * остаётся историей того, что собирались чинить, но ни исполнителя, ни согласованной суммы у неё
 * больше нет, — и человек обязан узнать это ДО нажатия, а не из карточки после.
 *
 * Экспортируется, потому что спрашивающих двое, а правило одно: своё окно отмены (Р10) получает
 * этот перечень пропом, а возврат отменённой заявки строит на нём свой — более широкий. Посчитай
 * окно свой список само, две копии матрицы сброса разошлись бы на первой же её правке, и одна из
 * двух обещала бы человеку не то.
 */
export function cancelErases(request: ServiceRequestDto): string[] {
  const items: string[] = [];
  const names = assignedNames(request);
  if (names.length > 0) items.push(`Назначенные исполнители: ${names.join(', ')}`);
  if (request.approval) {
    items.push(`Согласование объёма работ (ревизия ${request.approval.revision})`);
  }
  return items;
}

/**
 * Что снимает возврат отменённой заявки в «Новую». Сброс там шире отмены на целый цикл: виза ИТ,
 * весь объём работ и обе пометки отказа — заявка проходит путь заново.
 */
function reopenErases(request: ServiceRequestDto): string[] {
  const items = cancelErases(request);
  if (request.items.length > 0) {
    items.push(`Объём работ: ${request.items.length} поз., ревизия ${request.estimateRevision}`);
  }
  if (request.itApproval) items.push('Виза ИТ-службы');
  if (request.replacementRecommended || request.rejectionResolution) {
    items.push('Пометка «Рекомендована замена» и решение, принятое вместо ремонта');
  }
  return items;
}

/**
 * Actions whose only content is a reason (§5.3). Gathered in one place because they differ in
 * labels and in the door, not in behaviour: the window is one, and they can drift apart only in the
 * text a person reads before taking someone else's work away.
 *
 * Not all of them are transitions: a decline does not touch the status at all (Р7) but asks for the
 * reason through the same door — it is what the history reads to see why there are fewer executors.
 *
 * The cancel left this set (Р10): its content stopped being a reason alone, and it has a window of
 * its own. The rest have nothing to ask beyond «why». «Решена» by hand is not here either
 * (ADR 0257): it has a window of its own (`features/service-resolve`) that names what the click does.
 */
export function serviceReasonPrompts(request: ServiceRequestDto) {
  const version = request.version;
  const id = request.id;
  return {
    /*
     * Отказ идёт одной ручкой на всех (Р7). Второй дороги — отката `/status` из «Назначенной» —
     * больше нет вовсе: назначение переходом быть перестало, дуга `assigned → new` снята вместе со
     * статусом, и выбирать между ручками стало не из чего. Кто снимается, решает сама ручка: свою
     * строку у сотрудника, всю компанию у подрядчика.
     *
     * Успех говорит про состав, а не про статус: заявка и до отказа стояла в «Новой», и «возвращена
     * оператору» звучало бы как переход, которого не было. Ждёт ли она теперь распределения или
     * оставшихся исполнителей — отвечает очередь, пересчитанная сервером (Р7).
     */
    decline: {
      title: 'Отказ от заявки',
      label: 'Причина',
      okText: 'Отказаться',
      danger: true,
      success: 'Вы сняты с заявки',
      submit: (reason: string) => serviceRequestsApi.decline(id, { reason, version }),
    },
    rollbackAcceptance: {
      title: 'Отмена приёмки',
      label: 'Причина',
      okText: 'Отменить приёмку',
      danger: true,
      success: 'Приёмка отменена',
      submit: (reason: string) =>
        serviceRequestsApi.changeStatus(id, { status: 'done', reason, version }),
    },
    /*
     * The way back for a request resolved without executors (ADR 0257, decision 4). The reason is
     * required, as for the other rollbacks: the status door asks it of the administrator
     * (`serviceStatusChangeRequiresReason`). Nothing is listed as lost — the closing took the
     * completion date and the total, and that is exactly what the rollback gives back; the history
     * keeps the words of the closing.
     */
    rollbackResolved: {
      title: 'Откат решённой заявки',
      label: 'Причина',
      okText: 'Откатить в «Новую»',
      danger: true,
      success: 'Заявка снова «Новая»',
      submit: (reason: string) =>
        serviceRequestsApi.changeStatus(id, { status: 'new', reason, version }),
    },
    reopenRequest: {
      erases: reopenErases(request),
      title: 'Возврат отменённой заявки',
      label: 'Причина',
      okText: 'Вернуть в «Новую»',
      success: 'Заявка снова в работе',
      submit: (reason: string) =>
        serviceRequestsApi.changeStatus(id, { status: 'new', reason, version }),
    },
    /*
     * Отмены здесь больше нет (Р10): у неё появилось содержание сверх причины — решение «что
     * делаем вместо ремонта» и пометка «рекомендована замена», — и живёт она своим окном
     * (`features/service-cancel`). Одно-полевой `ReasonModal` третьего поля не знает, а добавить
     * его туда значило бы принести пометку замены вывозу мусора и заказу ТС, которые тем же окном
     * спрашивают свою причину.
     */
  } satisfies Record<string, ReasonPrompt>;
}
