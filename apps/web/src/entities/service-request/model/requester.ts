import type { ServiceRequestDto } from '@technic/contracts';
import { formatDate } from '@shared/lib';

/**
 * Who asked and when, on one line: «Иванов И. И. · 02.12.2026» (customer remark 2, ADR 0253).
 *
 * It replaces «Ждёт: сегодня» on the phone card and «ждёт …» in the detail card's status row. The
 * wait is still shown where it was measured — the age suffix of the desktop status tag — but the
 * line next to the status answers a different question people actually ask of a request they open:
 * whose is it and since when. The name is the «Заявитель» field (`responsibleName`), the person to
 * call, not the account that typed the form in; the date is the creation day, so it never moves the
 * way the wait does.
 *
 * One function for both places: a second wording would let the phone and the card tell different
 * stories about the same request.
 */
export function serviceRequestRequesterLine(
  request: Pick<ServiceRequestDto, 'responsibleName' | 'createdAt'>,
): string {
  return [request.responsibleName, formatDate(request.createdAt)].filter(Boolean).join(' · ');
}
