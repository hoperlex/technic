import type { EquipmentCandidateInput } from '@technic/contracts';
import { newIdempotencyKey } from '@shared/lib';

/**
 * Заявленный аппарат, ещё не отправленный: то, что окно «Сообщить об аппарате» кладёт в форму
 * заявки (план `docs/office-equipment-candidate-plan.md`, Р2, Р7, §9).
 *
 * ОКНО НИЧЕГО НЕ ОТПРАВЛЯЕТ САМО, и черновик — прямое следствие этого решения. Кандидат и заявка
 * рождаются одной транзакцией одного `POST /service-requests` (Р2): отдельной ручки «завести
 * кандидата» нет вовсе, и она оставляла бы кандидатов-сирот при каждом обрыве на втором шаге.
 * Поэтому окно заполняет форму и закрывается, подпись его кнопки — «Отправить с заявкой», а уходит
 * всё обычным «Сохранить» самой заявки.
 */
export interface EquipmentCandidateDraft {
  /**
   * Ключ идемпотентности ЭТОЙ попытки (§8). Живёт в черновике, а не рождается на каждое нажатие
   * «Сохранить», и это ровно требование плана: повтор после обрыва обязан нести тот же ключ, а
   * изменение сообщения — начинать новую попытку. Ключ на нажатие защищал бы только от двойного
   * клика (его и без того держит заблокированная кнопка), а от потерянного успешного ответа — нет:
   * человек нажал бы второй раз и завёл вторую заявку с вторым кандидатом.
   *
   * Правка сообщения рождает новый черновик и новый ключ: иначе изменённое тело под занятым ключом
   * получило бы 409 идемпотентности — отказ, из которого человеку нечего сделать.
   */
  intakeKey: string;
  /** Шесть реквизитов ровно в том виде, в каком они уйдут в теле заявки (Р7). */
  input: EquipmentCandidateInput;
  /** Тип словами: плашка под полем называет аппарат, а не идентификаторы справочников. */
  typeName: string;
  /**
   * The site of the reported unit, in the shape the request's customer pick used to read.
   *
   * The shape stays although the form has no «Для кого заявка» field since ADR 0253: the notice
   * under the equipment field reads only `objectLabel`. The place is already named by the person
   * (Р7), so nothing asks for it a second time — and a unit-less message cannot wait for a unit
   * choice that never comes.
   *
   * `departmentId` is always `null`: an observation has no owner department (Р7), the reviewer sets
   * it in the card form.
   */
  site: { objectId: string; objectLabel: string; departmentId: null };
}

/**
 * Собирает черновик и минтит ему ключ. Отдельной функцией, а не литералом в окне: ключ обязан
 * рождаться ровно там, где рождается сообщение, — забытый вызов в одной из будущих точек дал бы
 * черновик без ключа, то есть заявку, которую сервер отобьёт 400 уже после заполнения формы.
 */
export function equipmentCandidateDraft(
  input: EquipmentCandidateInput,
  labels: { typeName: string; objectLabel: string },
): EquipmentCandidateDraft {
  return {
    intakeKey: newIdempotencyKey(),
    input,
    typeName: labels.typeName,
    site: { objectId: input.objectId, objectLabel: labels.objectLabel, departmentId: null },
  };
}
