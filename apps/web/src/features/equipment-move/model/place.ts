import dayjs from 'dayjs';
import {
  OFFICE_EQUIPMENT_MOVE_CONFLICT_CODE,
  officeEquipmentStateLabels,
  type MoveOfficeEquipmentSide,
  type OfficeEquipmentDto,
  type OfficeEquipmentMoveConflictDetails,
  type OfficeEquipmentMovePlaceDto,
  type ServiceRequestDto,
} from '@technic/contracts';
import { serviceRequestObjectLabel } from '@entities/service-request';
import { isApiError } from '@shared/api';

/**
 * Pure helpers of the move window, kept out of the component so that the window stays under the
 * file-length budget: what a request declared about the place, the lock side the form was filled
 * from, the refusal body of a move that already happened, and a place in words.
 */

/** Что заявка сказала о месте: этим и объясняется баннер, подстановка и галочка (Р7). */
export interface Declared {
  objectId: string;
  objectLabel: string;
  /** Дата заявления — день заведения заявки: снимок объекта после создания не правится (Р6). */
  at: string;
  number: string;
}

/**
 * Заявленное место, ещё не разобранное (Р7). Спрашивается ВЫЧИСЛЯЕМЫЙ `objectMismatch`, а не факт
 * заявления (`objectOverridden`): первый гаснет сам — переносом единицы или подтверждающим
 * перемещением (Р8), — и баннер вместе с ним. Второй не гаснет ничем, и окно предлагало бы
 * подтвердить место по заявлению, разобранному полгода назад.
 *
 * Статус заявки условием не является: `objectMismatch` в DTO означает факт расхождения независимо
 * от него (Р8, находка Н12), а кнопка перемещения живёт у заявки до самого архива (Р6).
 */
export function declaredPlace(request: ServiceRequestDto | null | undefined): Declared | null {
  if (!request?.objectMismatch || !request.object) return null;
  const label = serviceRequestObjectLabel(request);
  if (!label) return null;
  return {
    objectId: request.object.id,
    objectLabel: label,
    at: dayjs(request.createdAt).format('DD.MM.YYYY'),
    number: request.displayNumber,
  };
}

/**
 * «Техника уже переехала» (Р3): текущее место из тела `409`, а не из общего текста ошибки.
 *
 * Разбирается здесь, потому что здесь известно, чего ждали: транспорт про ручки не знает и отдаёт
 * `details` как есть. Чужой отказ (403, 422, пятисотка) сюда не попадает — он уходит тостом.
 */
export function moveConflict(e: unknown): OfficeEquipmentMovePlaceDto | null {
  if (!isApiError(e) || e.code !== OFFICE_EQUIPMENT_MOVE_CONFLICT_CODE) return null;
  const details = e.details as OfficeEquipmentMoveConflictDetails | undefined;
  return details?.current ?? null;
}

/** The "from" side as the card shows it: the move's optimistic lock is exactly these five fields. */
export function shownPlace(equipment: OfficeEquipmentDto): MoveOfficeEquipmentSide {
  return {
    objectId: equipment.object.id,
    departmentId: equipment.department?.id ?? null,
    location: equipment.location,
    state: equipment.state,
    stateNote: equipment.stateNote,
  };
}

/** Место словами — тем же порядком, каким его называет отказ сервера: пустые части опускаются. */
export function placeWords(place: OfficeEquipmentMovePlaceDto): string {
  return [
    place.objectName,
    place.location,
    officeEquipmentStateLabels[place.state],
    place.stateNote,
  ]
    .filter((part) => part !== '')
    .join(' · ');
}
