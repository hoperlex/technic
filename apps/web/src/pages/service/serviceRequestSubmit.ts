import type {
  CreateServiceRequestInput,
  ModuleMailOutcome,
  ServiceRequestDto,
  WarrantyClaimSource,
} from '@technic/contracts';
import { serviceRequestsApi } from '@entities/service-request';
import type { EquipmentCandidateDraft } from '@features/missing-equipment';

/**
 * Обращение по гарантии, начатое из реестра (§9.5): техника и источник уже названы строкой
 * реестра, и в форме они не правятся — `itemId` позиции прошлого ремонта взять больше неоткуда,
 * а «поправленный» источник означал бы ссылку не на ту работу.
 */
export interface WarrantyClaimPreset {
  equipmentId: string;
  source: WarrantyClaimSource;
  /** Позиция объёма работ прошлой заявки; у гарантии поставщика её нет (Р26). */
  itemId: string | null;
  /** На что гарантия — подпись для подсказки: человек должен видеть, на что ссылается. */
  subject: string;
}

/** Значения формы заявки: то, что человек заполнил, а не то, что уйдёт на сервер. */
export interface ServiceFormValues {
  /**
   * Наименование аппарата. Необязателен (Р5): пустым его оставляет держатель права
   * `serviceRequests.createWithoutEquipment`, и тогда предмет заявки называет одно описание.
   */
  officeEquipmentId?: string;
  /**
   * «Аппарат стоит на другом объекте» (Р16) — пара, а не одно поле, и уходит она только целиком:
   * пометка без объекта и объект без пометки схему заведения не проходят (422). При правке пары нет
   * вовсе — заявленный факт историчен и правке не подлежит.
   */
  objectOverridden?: boolean;
  /**
   * One field, two meanings that the unit tells apart (ADR 0253): with a unit it is the site the
   * unit really stands on (the declared pair above, or the author's own site for a unit that stands
   * outside the account's sites); without a unit it is the request's customer site.
   */
  objectId?: string;
  description: string;
  responsibleName: string;
  responsiblePhone: string;
  /** Подразделение заявителя (Н11): идентификатор отдела либо площадки — смотря какая ось. */
  requesterPlaceId?: string;
  warrantySource?: WarrantyClaimSource;
  isUrgent?: boolean;
  urgencyReason?: string;
}

/** Что форма знает помимо своих полей: подбор заказчика, ось подразделения, вложения и режим. */
export interface ServiceFormContext {
  /** `null` — заведение новой заявки. */
  request: ServiceRequestDto | null;
  claim?: WarrantyClaimPreset | null;
  /**
   * The customer department of a NEW request, when the portal can name it; absent otherwise and
   * never `null` (ADR 0253). The form no longer asks "for whom", so the department is the author's:
   * the one named in «Откуда обращаетесь», or the sole department of a department-axis author who
   * files without a unit. Absent means "the server derives it" (the unit's owner department, then
   * the author's sole one) — `null` would read as "filed from a site" and switch that hint off.
   * Ignored when updating: an edit never changes the customer.
   */
  customerDepartmentId?: string;
  /**
   * The chosen unit stands outside the account's sites (`objectInOwnScope: false`). The override
   * pair is then not declared by the person but follows from the form: the request's site must be
   * the author's own, or the author files it and never sees it again.
   *
   * A flag from the form rather than a conclusion from the fields: an empty `objectId` occurs both
   * for a unit on the author's site (nobody declared anything) and for a foreign site where the
   * department has no site of its own, and the two cannot be told apart here.
   */
  foreignSite: boolean;
  /** Подразделение заявителя — только когда выбор был (Н11); иначе пустой объект. */
  requesterPlace: { requesterDepartmentId?: string; requesterObjectId?: string };
  fileIds: string[];
  /**
   * Заявленный аппарат ВМЕСТО выбранной единицы (план кандидата, Р2, Р5): его кладёт в форму окно
   * «Сообщить об аппарате», а отправляет — обычное «Сохранить» заявки. Третий входной способ
   * предмета, и три способа исключают друг друга: схема заведения принимает либо единицу, либо
   * кандидата, либо ни того ни другого (право `createWithoutEquipment`).
   *
   * КОНТЕКСТОМ, А НЕ ПОЛЕМ ФОРМЫ, по той же причине, что и вложения: своего `Form.Item` у сообщения
   * нет — показывать нечего, плашку рисует ссылка под полем, — а необъявленные поля форма в
   * `onFinish` не отдаёт вовсе. Пришедшее «полем» значение было бы здесь всегда пустым.
   *
   * Только у заведения: при правке предмет не меняют вовсе, а сообщение о технике исторично —
   * переписанное задним числом свидетельство ничего не доказывает (Р12).
   */
  equipmentCandidate?: EquipmentCandidateDraft;
  /**
   * Есть ли у учётки право `serviceRequests.urgency` (план профилей оргтехники, Р10; план предмета
   * заявки, Р9). Касается обоих режимов, но по-разному.
   *
   * У ПРАВКИ без права не уходит вся пара. Сервер спрашивает право по ЭФФЕКТУ — по разнице пары со
   * строкой заявки, — и форма, шлющая пару всегда, отказ получила бы ровно тогда, когда человек
   * тронул галочку.
   *
   * У ЗАВЕДЕНИЯ без права `isUrgent` не бывает `true` вовсе: срочность назначает «Ведение» (Р9), и
   * `POST` с `true` без права отвечает 403. Галочки в форме у такой учётки нет, но гасится
   * значение и здесь: скрытое поле — не то же самое, что отсутствующее, и уцелевшее в форме
   * значение стоило бы человеку отказа по полю, которого он на экране не видел. `false` при этом
   * уходит всегда и принимается всегда — это не запрос срочности, а её отсутствие.
   */
  canUrgency: boolean;
  prepareCreate?: (body: CreateServiceRequestInput) => {
    body: CreateServiceRequestInput;
    key: string;
  };
}

/**
 * Отправка формы заявки: заведение и правка одной дорогой.
 *
 * Отдельным модулем от самой формы — не ради длины файла, а потому что это два разных предмета:
 * форма отвечает на «что человек видит и заполняет», здесь — «во что это складывается и какими
 * ручками уходит». Ручек у правки заявки на расходники, например, две, и знать об этом полям
 * незачем.
 *
 * A new request is always a repair (ADR 0253): the form no longer asks the kind. An edit never sends
 * `kind` — it cannot change, and the update schema does not accept it.
 *
 * An edit also sends neither the customer department nor the comment. The server reads an absent
 * field as "unchanged" and a present one as a change to check, so the portal says nothing about what
 * it no longer shows: `null` or an empty string there would wipe the saved customer or comment.
 *
 * Номенклатуры здесь больше нет ни у заведения, ни у правки (Р15): состав заполняет исполнитель
 * своей ручкой `PUT /:id/consumables`. Принимать строки заведение не перестало — ИТ-служба заводит
 * заявку за сотрудника, зная состав сразу, — но форма портала их не спрашивает, и слать ей нечего.
 */
export async function submitServiceRequest(
  values: ServiceFormValues,
  ctx: ServiceFormContext,
): Promise<{ request: ServiceRequestDto; mail: ModuleMailOutcome | null }> {
  /*
   * Аппарат: пустая строка и «поля нет» означают тут одно — заявку без аппарата (Р5). Дальше от
   * этого ответа зависят три поля тела, и потому он считается один раз и наверху.
   */
  const equipmentId = values.officeEquipmentId || null;
  // Позиция прошлого ремонта уходит только вместе с источником `item` и только той, что назвал
  // реестр: сервер сверяет её с техникой заявки и отвечает 422, если она чужая (Р26).
  //
  // Без аппарата гарантийного обращения не бывает вовсе (Р7): спорят о гарантии на КОНКРЕТНУЮ
  // единицу. Блока в форме там нет, но значение в ней остаться может — выбрали аппарат, назвали
  // источник, аппарат убрали, — и отправленное, оно стоило бы человеку отказа схемы по полю,
  // которого он на экране уже не видит.
  const warrantyClaim =
    equipmentId && values.warrantySource
      ? {
          source: values.warrantySource,
          itemId: values.warrantySource === 'item' ? (ctx.claim?.itemId ?? null) : null,
        }
      : undefined;
  // Без права срочность не объявляется ни при каких обстоятельствах (Р9): у заведения её ставит
  // «Ведение», и `true` от учётки без права сервер отбивает 403 — вместе со всей заявкой.
  const isUrgent = ctx.canUrgency && !!values.isUrgent;
  /**
   * Пара уходит ЦЕЛИКОМ: снятая галочка обязана унести и причину — порознь их не принимает ни
   * схема, ни CHECK в базе. Отсюда же и её отдельность от `common`: половину пары не отправишь, а
   * значит выбор бывает только один — вся пара или ни одного поля.
   */
  const urgency = {
    isUrgent,
    urgencyReason: isUrgent ? (values.urgencyReason?.trim() ?? '') : '',
  };
  const common = {
    description: values.description.trim(),
    responsibleName: values.responsibleName?.trim() ?? '',
    responsiblePhone: values.responsiblePhone?.trim() ?? '',
    warrantyClaim,
  };

  if (ctx.request) {
    const saved = await serviceRequestsApi.update(ctx.request.id, {
      ...common,
      /*
       * БЕЗ ПРАВА СРОЧНОСТИ ПАРА НЕ УХОДИТ ВОВСЕ (Р10) — и это не то же самое, что прислать
       * `isUrgent: false`. Сервер считает право по разнице со строкой заявки: пустое место он
       * склеит из самой заявки и решения об очереди не увидит, а `false` у срочной заявки —
       * увидит и ответит 403. Спрятанная галочка, превращённая в «снятие», стоила бы заявителю
       * правки описания.
       *
       * Заведение (ниже) шлёт пару всегда: объявить срочность при подаче — просьба заявителя, и
       * серверная дверь там открыта намеренно.
       */
      ...(ctx.canUrgency ? urgency : {}),
      version: ctx.request.version,
    });
    // Правка письма службе не шлёт: заявка никуда не переходила, а «исправили формулировку» — не
    // событие. Исход у неё поэтому всегда «письмо не требовалось».
    return { request: saved, mail: null };
  }

  /*
   * ГДЕ АППАРАТ СТОИТ НА САМОМ ДЕЛЕ — один ответ, собираемый из ДВУХ разных источников.
   *
   * Первый — поле «Где он на самом деле» (Р16): человек ЗАЯВЛЯЕТ расхождение по аппарату своей
   * площадки, и его же отвечает отдельская ось у аппарата чужой (Р6) — там поле спрашивает свою
   * площадку прямо.
   *
   * Второй — ПЛОЩАДКА АВТОРА у аппарата вне его площадок (Р5): тот же `objectId`, но спрашивается
   * он не галочкой, а прямо («На какой вашей площадке он стоит») — и у отдельской, и у объектной
   * оси (ADR 0253: поля заказчика больше нет, и объектной оси его площадку называть было нечем).
   * Без этого заявка на такой аппарат ушла бы на объект карточки — то есть на чужой, — получая 403
   * после заполнения всей формы.
   */
  const overrideObjectId = equipmentId ? (values.objectId ?? null) : null;
  /*
   * Пометка «не тот объект» (Р16) — утверждение о расхождении снимка заявки с карточкой единицы, и
   * без единицы расходиться не с чем (Р7). Поэтому она гасится здесь, а не только прячется блоком:
   * значение в форме переживает и очистку поля техники (блок реквизитов уходит с экрана вместе со
   * своим сбросом), и уйди оно на сервер — заявка получила бы отказ схемы по невидимому полю.
   *
   * ОБЪЕКТ ЗАДАЁТ ПОМЕТКУ, а не наоборот: пара уходит только целиком (схема отбивает половинки),
   * и аппарат вне своих площадок сам по себе её не включает — у роли отдела без единой своей
   * площадки называть в ней нечего, и заявка законно записывается на объект карточки, держась
   * области своим отделом-заказчиком (Р6).
   */
  const objectOverridden = !!overrideObjectId && (!!values.objectOverridden || ctx.foreignSite);
  /*
   * ТРЕТИЙ ВХОДНОЙ СПОСОБ ПРЕДМЕТА (план кандидата, Р2, Р5), и он ОТМЕНЯЕТ четыре поля сразу.
   *
   * Схема заведения отбивает ветку кандидата, пришедшую вместе с любым из них: `officeEquipmentId`
   * (второй способ назвать тот же предмет), `objectOverridden` и `objectId` (место аппарата
   * называет сам кандидат) и гарантийное обращение (гарантию читают из карточки, а карточки ещё
   * нет). Гасятся они здесь, а не только прячутся формой: значение переживает и очистку поля, и
   * закрытие блока, а уйди оно на сервер — заявка получила бы отказ по полю, которого человек на
   * экране уже не видит.
   *
   * `officeEquipmentId` при этом не `null`, а ОТСУТСТВУЕТ: схема отличает «аппарата у заявки нет»
   * (законный ответ держателя `createWithoutEquipment`) от «предмет назван дважды», и явный `null`
   * рядом с кандидатом прочитался бы вторым.
   */
  /*
   * ВЫБРАННАЯ ЕДИНИЦА ПОБЕЖДАЕТ СООБЩЕНИЕ, если каким-то путём остались оба: человек сообщил об
   * аппарате, а потом всё-таки нашёл его в справочнике — либо его подставил разбор 409 дубля.
   * Схема заведения принимает ровно один способ назвать предмет и на два отвечает отказом, так что
   * выбирать всё равно приходится; выбираем в пользу того, что человек видит в поле.
   */
  const candidate = equipmentId ? undefined : ctx.equipmentCandidate;
  const payload: CreateServiceRequestInput = {
    ...common,
    ...urgency,
    // Подразделение заявителя — выбором из своих и только когда выбор был (Н11).
    ...ctx.requesterPlace,
    ...(candidate
      ? { equipmentCandidate: candidate.input, warrantyClaim: undefined }
      : // Явным `null`, а не пропуском: «аппарата у заявки нет» — ответ, а не умолчание клиента.
        { officeEquipmentId: equipmentId }),
    // The only kind a new request has (ADR 0253). Explicit rather than left to the schema default:
    // a receipt replay and an older server both read the body as sent.
    kind: 'repair',
    // The create schema's OUTPUT type has the defaulted field as required; the portal no longer
    // asks it, so a new request is filed with the empty default the server would apply itself.
    comment: '',
    ...(ctx.customerDepartmentId ? { customerDepartmentId: ctx.customerDepartmentId } : {}),
    /*
     * У `objectId` ДВА СМЫСЛА, и различает их аппарат — ровно как на сервере (Р6).
     *
     * С АППАРАТОМ это «где он стоит на самом деле», и уходит поле только парой с пометкой: пометка
     * без объекта и объект без пометки одинаково отвергаются схемой. Нетронутая галочка не шлёт ни
     * того ни другого — умолчание заявки — объект из карточки техники, и присланный вместе с ним
     * `objectId` сервер прочёл бы как заявление о расхождении, которого никто не делал. Значение
     * при этом собрано выше из двух источников (`overrideObjectId`): у аппарата чужой площадки
     * его называет не галочка, а сама форма — заявленным местом либо выбранным заказчиком.
     *
     * БЕЗ АППАРАТА то же поле называет ЗАКАЗЧИКА-площадку: колонка `equipment_object_id` заведует
     * областью роли площадки, и завести туда заявку иначе нечем. Пара с пометкой здесь невозможна
     * (выше), поэтому два смысла не путаются: с пометкой — «не тот объект», без аппарата — «для
     * кого». Вторая половина пары, отдел, тогда не уходит вовсе (форма его не передаёт): обе сразу
     * схема не принимает.
     *
     * У аппарата чужой площадки оба смысла СОВПАДАЮТ, и это не совмещение, а решение Р5: заявка
     * записывается на ту самую свою площадку, которую человек назвал, — иначе он отправил бы её и
     * не увидел.
     */
    objectOverridden: !candidate && objectOverridden,
    objectId: candidate
      ? undefined
      : equipmentId
        ? objectOverridden
          ? (overrideObjectId ?? undefined)
          : undefined
        : (values.objectId ?? undefined),
    fileIds: ctx.fileIds,
  };
  // The candidate branch keeps its existing pair receipt; ordinary creation uses the shared
  // draft attempt so a lost response can replay the exact body after restoration.
  const attempt = candidate
    ? { body: payload, key: candidate.intakeKey }
    : ctx.prepareCreate?.(payload);
  return serviceRequestsApi.create(attempt?.body ?? payload, attempt?.key);
}
