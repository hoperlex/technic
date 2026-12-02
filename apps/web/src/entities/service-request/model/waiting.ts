import {
  type AccessSubject,
  type Permission,
  isServiceRequestClosed,
  isWaitingOn,
  type ServiceRequestDto,
  serviceHasExecutors,
  serviceStepLabelFor,
  serviceWaitingOnLabels,
} from '@technic/contracts';

/**
 * Возраст ожидания и подпись состояния — то, чем список заявок на обслуживание отличается от
 * соседних модулей (Р36). Заявка здесь не «висит вообще», а висит **в текущем ожидании**: стороны
 * передают её друг другу, и вопрос «кто тянет» — это вопрос «сколько дней заявка стоит там, где
 * стоит», а не «сколько прошло с заведения».
 *
 * Считается по `statusChangedAt`, но меряет он не статус (Р4). После слияния статусов (Р2)
 * половина смен ответственной стороны идёт БЕЗ смены статуса — назначение, предъявление объёма
 * работ, согласование, — и колонку сервер обнуляет тогда, когда меняется тот, кого ждут: сторона
 * либо человек, которому передали работу. Иначе заявка, вчера переданная новому исполнителю,
 * показывала бы «в работе 9 дней» про чужое ожидание. Имя колонки при этом прежнее: переименование
 * ради уточнения смысла стоило бы миграции, а смысл живёт здесь.
 */

const DAY = 86_400_000;

/** Сколько полных суток заявка стоит в текущем ожидании (Р4). */
export function statusAgeDays(statusChangedAt: string, now: Date = new Date()): number {
  const at = Date.parse(statusChangedAt);
  if (Number.isNaN(at)) return 0;
  return Math.max(0, Math.floor((now.getTime() - at) / DAY));
}

/**
 * Возраст словами: «сегодня», «3 дня», «12 дней». Русское склонение — 1 день, 2–4 дня, 5–20
 * дней; 11–14 всегда «дней».
 */
export function statusAgeLabel(statusChangedAt: string, now: Date = new Date()): string {
  const days = statusAgeDays(statusChangedAt, now);
  if (days === 0) return 'сегодня';
  const tail = days % 100;
  const last = days % 10;
  const form =
    tail >= 11 && tail <= 14
      ? 'дней'
      : last === 1
        ? 'день'
        : last >= 2 && last <= 4
          ? 'дня'
          : 'дней';
  return `${days} ${form}`;
}

/** Вторая строка столбца состояния: что написать и чьим это выглядит — своим или чужим. */
export interface ServiceStatusLine {
  text: string;
  /** Ход за смотрящим: строка заметная и, где есть куда вести, кликабельная (Р117). */
  mine: boolean;
}

/**
 * Подпись состояния заявки — вторая строка объединённого столбца «Статус» (Р100, §4 плана).
 *
 * Одна функция на три прежних вопроса («где заявка», «кого ждут», «что требуется от меня»):
 * лицо здесь меняет подписи только префикс, а сам шаг берётся из `serviceStepLabels` — единого
 * словаря контрактов (Р101). Двумя словарями это и разъезжалось: прежний `serviceTodoLabel` знал
 * три статуса из девяти и про заморозку не узнал бы вовсе.
 *
 * Учётка приходит параметром, а не берётся из портала: слой сущностей не знает ни `useAuth`, ни
 * правил доступа — сторону считает `isWaitingOn` контрактов, одинаково на портале и на сервере.
 *
 * `null` — в столбце прочерк: у принятой и отменённой заявки хода нет и ждать в них нечего.
 */
export function serviceStatusLine(
  request: Pick<ServiceRequestDto, 'status' | 'waitingOn' | 'holdReason' | 'service' | 'executors'>,
  subject: AccessSubject | null | undefined,
  can: (permission: Permission) => boolean,
): ServiceStatusLine | null {
  if (isServiceRequestClosed(request.status)) return null;

  // Заморозку не ждёт никто (Р111): подпись у неё одна на всех и объясняет остановку причиной —
  // «Отложена» без неё сообщала бы факт, не отвечая, чего ждать и сколько (Р107).
  if (request.status === 'on_hold') {
    return {
      text: request.holdReason ? `Отложена: ${request.holdReason}` : 'Отложена',
      mine: false,
    };
  }

  const mine = isWaitingOn(subject, request.waitingOn, can);

  /*
   * «Ждёт документов» здесь больше нет (ADR 0257, section 2): закрывающий документ никому не
   * обязателен, и столбец не обещает бумагу, которую никто не должен приносить. Решённая заявка
   * подписывается как любая другая — по стороне ожидания.
   */

  /*
   * «Вам: …» is read by the pair «status + whom the queue waits for» plus one fact the pair cannot
   * say — whether the request has executors (the same reading as the status tag:
   * `service` + `executors`, the contractor company has no named rows). «Новая» waits for the
   * operator both when nobody is assigned («назначить исполнителей») and when a contractor is
   * («принять в работу»: the contractor does not take a request into work in the portal), and
   * «В работе» waits for the own executor or, for a contractor, for the operator («решить заявку»).
   *
   * The SIDE is not recomputed on the portal: the server counted it (`serviceRequestWaitingOn`), and
   * a second reading of those columns would drift from the queue silently — the label would call
   * for one step while the «waiting for me» badge selected requests by another rule.
   *
   * Somebody else's move is labelled by the side (`serviceWaitingOnLabels`): there the viewer needs
   * to know whom the request waits for, not what exactly that person will do.
   */
  return mine
    ? {
        text: `Вам: ${serviceStepLabelFor(
          request.status,
          request.waitingOn,
          serviceHasExecutors({
            serviceCounterpartyId: request.service?.id ?? null,
            executorCount: request.executors.length,
          }),
        )}`,
        mine: true,
      }
    : { text: serviceWaitingOnLabels[request.waitingOn], mine: false };
}
