import type { App, FormInstance } from 'antd';
import {
  OFFICE_EQUIPMENT_CANDIDATE_CONFLICT_CODES,
  type OfficeEquipmentCandidateParkDuplicateDetails,
} from '@technic/contracts';
import { isApiError } from '@shared/api';
import type { FormBlockersApi } from '@shared/ui';
import { serviceRequestErrorMessage as errorMessage } from '@entities/service-request';

/** Тосты окна: то же, что отдаёт `App.useApp()`, — свой тип антом наружу не выведен. */
type MessageApi = ReturnType<typeof App.useApp>['message'];

/**
 * Отказ сервера при заведении и правке заявки на обслуживание — в том виде, в каком его видит
 * человек: причина под своим полем, а не тост в углу (ADR 0094).
 *
 * ТРИ КОДА ОТКАЗА У ЗАЯВКИ БЕЗ АППАРАТА (Р5, Р6 плана расходников и закупки, ADR 0146, решение 6),
 * и разбираются они по-разному:
 *
 *   * **403** — права заводить такую заявку нет. Полей в ответе нет и быть не может: отвечает
 *     страж права, а не проверка значения, — поэтому слова кладутся на поле «Наименование аппарата». Оно
 *     тут не виновник, а ВЫХОД: отказ снимается тем, что аппарат называют. Тостом это сказать
 *     нельзя — он уедет в угол экрана, ничего не пометив и никуда не прокрутив;
 *   * **400** — отказ схемы (`validation_error`, поля приходят в `fields`);
 *   * **422** — отказ маршрута: чужой объект своей оси, выбор поперёк оси. Тоже с `fields`, и
 *     текст в них маршрутный — он и встаёт под полем.
 *
 * Разделять 400 и 422 порталу не нужно вовсе, и это не упрощение: форма ответа у них одна
 * (`fields` с текстом), а показывает портал то, что сказал сервер. Различие живёт на сервере, где
 * общий обработчик zod отвечает 400 там, где сама ручка ответила бы 422.
 *
 * ЧЕТВЁРТЫЙ КОД — 409 ДУБЛЯ В ПАРКЕ у ветки сообщения о технике (план кандидата, Р10, §9), и он
 * единственный, из которого портал может ПРОДОЛЖИТЬ заявку сам. Разбирается он ниже отдельным
 * помощником: у отказа три редакции, и подставить найденную единицу можно ровно в одной.
 *
 * Отдельным модулем от формы — по той же причине, что и сосед `serviceMailNotice`: разбор ответа и
 * заполнение полей отвечают на разные вопросы, а форма и без него упирается в порог длины файла.
 */

/**
 * 409 «такой аппарат в справочнике уже есть»: что портал делает вместо человека.
 *
 * ИДЕНТИФИКАТОР ЗАПОЛНЕН РОВНО У ОДНОЙ ИЗ ТРЁХ РЕДАКЦИЙ отказа — у активной карточки в области
 * заявителя (Р10). Тогда портал ставит её в поле «Наименование аппарата», убирает сообщение о технике и
 * говорит словами, что произошло: человек искал этот аппарат и не нашёл (чаще всего из-за опечатки
 * в номере), а заявку он заводил не ради справочника — она должна уйти по найденной единице.
 *
 * У двух других редакций идентификатора нет, и подставлять нечего: неактивную карточку селектор не
 * показывает и сервер всё равно отобьёт (Ф2), а у чужой не раскрывается даже наименование. Там
 * остаётся сказать словами — тем текстом, что прислал сервер, — и человек либо поправит номер, либо
 * обратится к тому, кто ведёт справочник.
 */
function parkDuplicateOf(error: unknown): OfficeEquipmentCandidateParkDuplicateDetails | null {
  if (!isApiError(error) || error.status !== 409) return null;
  if (error.code !== OFFICE_EQUIPMENT_CANDIDATE_CONFLICT_CODES.parkDuplicate) return null;
  const details = error.details as OfficeEquipmentCandidateParkDuplicateDetails | undefined;
  return details?.kind === 'parkDuplicate' ? details : null;
}
export function reportServiceRequestFailure(
  error: unknown,
  {
    withoutEquipment,
    blockers,
    message,
    form,
  }: {
    /**
     * Заводилась заявка БЕЗ аппарата: поле было пустым, и тело ушло с `officeEquipmentId: null`.
     * От этого зависят оба разбора ниже — и 403, и смысл имени `objectId` в отказе.
     *
     * Правки это не касается вовсе: аппарат там не меняют (поле выключено), и 403 на сохранение
     * говорит про заказчика, а не про предмет, — поставленный к выключенному полю, он указал бы
     * человеку на то, чего тот всё равно не поправит.
     */
    withoutEquipment: boolean;
    blockers: FormBlockersApi;
    message: MessageApi;
    /**
     * Сама форма — ею портал продолжает заявку после 409 дубля (Р10): найденная единица встаёт в
     * поле «Наименование аппарата», а сообщение о технике снимается. Двумя значениями, а не одним: отправь
     * форма оба предмета сразу, схема ответила бы отказом «предмет заявки один».
     *
     * Необязательна: правка и обычное заведение этой ветки не имеют вовсе.
     */
    form?: FormInstance;
  },
): void {
  const duplicate = parkDuplicateOf(error);
  if (duplicate) {
    if (duplicate.officeEquipmentId && form) {
      form.setFieldValue('equipmentCandidate', undefined);
      form.setFieldValue('officeEquipmentId', duplicate.officeEquipmentId);
      message.warning(
        `Этот аппарат уже есть в справочнике: ${duplicate.title ?? 'карточка найдена'}. Мы выбрали его в заявке — проверьте и сохраните ещё раз.`,
      );
      return;
    }
    // Подставить нечего: остаётся дословный ответ сервера — он и объясняет, какая это из редакций.
    message.warning(errorMessage(error));
    return;
  }
  if (withoutEquipment && isApiError(error) && error.status === 403) {
    blockers.raise({ officeEquipmentId: error.message });
    return;
  }
  /*
   * The form has no field named after the customer department (ADR 0253), so a refusal about it
   * would fall into a toast. It lands on «Откуда обращаетесь», the only place the portal asks for
   * a department; when that field is not on screen (the department is derived), the lookup finds no
   * field and the toast stays, which is the honest outcome — there is nothing the person can fix.
   * `objectId` needs no alias: with a unit it is «Где он на самом деле» and without one it is
   * «Объект», both named `objectId` in the form.
   */
  const alias: Record<string, string> = { customerDepartmentId: 'requesterPlaceId' };
  // 409 «по этой технике уже есть открытая заявка» (Р21) — обычный ответ, а не сбой, и поля у него
  // нет: он про заявку целиком.
  if (!blockers.fromApi(error, alias)) message.error(errorMessage(error));
}
