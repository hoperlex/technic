import { BEARER_REFUSED_ERROR_CODE, PORTAL_SESSION_ERROR_CODES } from '@technic/contracts';

export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly fields?: Record<string, string>,
    /**
     * Разбор отказа машиной, а не человеком: список предупреждений выписки с отпечатком (Р21),
     * коды блокеров задания (Р11а). `fields` для этого не годится — там `Record<string, string>`
     * под пометки полей формы, и ни массив, ни вложенный объект в него не кладутся.
     *
     * Тип намеренно широкий: транспорт отдаёт это тело как есть, а форму каждого `details`
     * описывает контракт своей ручки (`WaybillAckRequiredDetails`).
     */
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

/** Чем 409 объясняется, если это не расхождение версий: свой код и тело для разбора порталом. */
interface ConflictOptions {
  code?: string;
  /**
   * Пометки полей формы — те же, что у `badRequest` и `unprocessable` (ADR 0094). 409 бывает не
   * только расхождением версий, но и отказом по конкретному полю («модель с таким наименованием
   * уже заведена»), а без пути поля портал показать его может лишь тостом поверх формы — то есть
   * ровно мимо того места, которое человеку и надо исправить.
   */
  fields?: Record<string, string>;
  details?: unknown;
}

export const err = {
  unauthorized: (m = 'Требуется авторизация') => new AppError(401, 'unauthorized', m),
  forbidden: (m = 'Доступ запрещён') => new AppError(403, 'forbidden', m),
  notFound: (m = 'Не найдено') => new AppError(404, 'not_found', m),
  /**
   * 409. Код по умолчанию `version_conflict` — им портал показывает «откройте заново», и таких
   * отказов подавляющее большинство. Свой код передаётся вторым аргументом ради рукопожатия
   * выписки (`waybill_ack_required`, Р21): исход у него другой — окно подтверждения со свежим
   * списком, — и различить два исхода на один код было бы нечем.
   */
  conflict: (m = 'Конфликт версий — обновите данные и повторите', options?: ConflictOptions) =>
    new AppError(409, options?.code ?? 'version_conflict', m, options?.fields, options?.details),
  /**
   * 400. `details` — тот же разбор машиной, что у 409 и 422: список нарушений выдачи полномочия
   * (`GrantValidationDetailsDto`) в `fields` не кладётся — там `Record<string, string>` под пометки
   * полей формы, а нарушений бывает несколько и у каждого свои виновники.
   */
  badRequest: (m = 'Некорректный запрос', fields?: Record<string, string>, details?: unknown) =>
    new AppError(400, 'bad_request', m, fields, details),
  unprocessable: (
    m = 'Некорректная структура запроса',
    fields?: Record<string, string>,
    details?: unknown,
  ) => new AppError(422, 'unprocessable_entity', m, fields, details),
  validation: (fields: Record<string, string>) =>
    new AppError(400, 'validation_error', 'Ошибка валидации', fields),
  inactive: (m = 'Аккаунт не активирован') => new AppError(403, 'account_inactive', m),
  /**
   * Дверь закрыта РУБИЛЬНИКОМ ПРИЁМА, а не правами (план
   * `docs/office-equipment-request-subject-plan.md`, Р10; контракт — план кандидата, §14).
   *
   * 403 со СВОИМ кодом, а не общий `forbidden`, и код здесь несёт ту же работу, что
   * `waybill_ack_required` у 409: исход у человека другой. «Вам не положено» лечится выдачей права
   * и адресовано администратору учёток; «приём закрыт» не лечится ничем на стороне человека — ключ
   * щёлкает выкат, и просить права бессмысленно. Один код на два исхода отправил бы половину
   * обращений не туда, а разбирать отказ по тексту сообщения клиент не должен: текст правится
   * редактурой, код — контрактом.
   *
   * Заведена ФАБРИКОЙ, а не разовым `new AppError` у ручки, — тем же приёмом, что `inactive` и
   * `unavailable` рядом: второй рубильник обязан отвечать той же формой, а не своей опечаткой в
   * строке кода.
   */
  featureDisabled: (m = 'Приём временно закрыт') => new AppError(403, 'feature_disabled', m),
  /**
   * Операция требует того, что сейчас недоступно, — не по вине запроса. Заведена ради почты:
   * регистрацию, которую невозможно подтвердить письмом, нельзя принять молча, будто всё удалось.
   */
  unavailable: (m = 'Сервис временно недоступен') => new AppError(503, 'service_unavailable', m),
  invalidCredentials: (m = 'Неверный логин или пароль') =>
    new AppError(401, 'invalid_credentials', m),
  /*
   * Refusals of the cookie session (ADR 0261). Each has a code of its own because the portal reacts
   * to each differently (retry after `/auth/me`, wait a second, never retry), and a drifted
   * `PUBLIC_ORIGIN` must be recognizable at once instead of reading as a lost CSRF cookie. The text
   * is for people, the code is the contract.
   */
  originMismatch: (m = 'Недопустимый источник запроса') =>
    new AppError(403, PORTAL_SESSION_ERROR_CODES.originMismatch, m),
  csrfFailed: (m = 'Не подтверждён источник запроса — обновите страницу') =>
    new AppError(403, PORTAL_SESSION_ERROR_CODES.csrfFailed, m),
  crossSiteRefused: (m = 'Запрос с другого сайта отклонён') =>
    new AppError(403, PORTAL_SESSION_ERROR_CODES.crossSiteRefused, m),
  accountMismatch: (m = 'В этом браузере вошли под другой учётной записью — обновите страницу') =>
    new AppError(403, PORTAL_SESSION_ERROR_CODES.accountMismatch, m),
  refreshInFlight: (m = 'Сессия обновляется в другой вкладке — повторите') =>
    new AppError(401, PORTAL_SESSION_ERROR_CODES.refreshInFlight, m),
  noSession: (m = 'Требуется авторизация') =>
    new AppError(401, PORTAL_SESSION_ERROR_CODES.noSession, m),
  bearerRefused: (m = 'Токен доступа больше не принимается — войдите заново') =>
    new AppError(401, BEARER_REFUSED_ERROR_CODE, m),
};
