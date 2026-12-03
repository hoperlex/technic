import {
  SERVICE_REQUEST_REPEAT_WINDOW_DEFAULT_DAYS,
  type ServiceRequestDto,
  type ServiceRequestRepeatDto,
} from '@technic/contracts';

/**
 * How the "other requests on the same unit" mark words itself (ADR 0259).
 *
 * A SHARED MODULE, BECAUSE FOUR PLACES SHOW THE MARK: the tag at the number in the list, the same
 * tag in the badges of the phone card, the line of the request card and the label of the list
 * filter. Let their captions part, and one number would read as two facts — and the window would
 * part first: "within 30 days" in the hint against "recently" in the card.
 *
 * THE WORDS ARE NEUTRAL ON PURPOSE. The mark answers "there are other requests on this unit around
 * this date" and nothing more: not "a repeat" (it never compares what broke), not "closed" or
 * "previous" (neighbours are counted in both directions and in any status except cancelled). The
 * PERIOD IS ALWAYS NAMED: the window arrives in the mark itself (`windowDays`) so that a person has
 * something to argue with; "recently" in its place would make the mark irrefutable, and so useless.
 */

/**
 * A numeral with a noun in Russian: 1 заявка, 2–4 заявки, 5–20 заявок; 11–14 always take the last
 * form.
 *
 * A copy of its own rather than a shared helper: the same four lines stand in `statusAgeLabel` next
 * door and in `calendarDaysLabel` of the equipment requests. Merging them into one utility is a
 * separate job over the whole portal, and doing it in passing from the caption of one tag would
 * mean touching other screens.
 */
function plural(n: number, one: string, few: string, many: string): string {
  const tail = n % 100;
  if (tail >= 11 && tail <= 14) return `${n} ${many}`;
  const last = n % 10;
  if (last === 1) return `${n} ${one}`;
  if (last >= 2 && last <= 4) return `${n} ${few}`;
  return `${n} ${many}`;
}

/** The window in words after "за": «30 дней», «1 день». */
function daysLabel(days: number): string {
  return plural(days, 'день', 'дня', 'дней');
}

/** The window in words after "в пределах" (genitive): «30 дней», «1 дня», «21 дня». */
function daysWithin(days: number): string {
  return days % 10 === 1 && days % 100 !== 11 ? `${days} дня` : `${days} дней`;
}

/** The text of the tag: «+2 по аппарату». */
export function serviceRepeatTagLabel(repeat: ServiceRequestRepeatDto): string {
  return `+${repeat.count} по аппарату`;
}

/**
 * The hint of the tag. It says exactly what was counted — other requests ON THE UNIT within the
 * period — and nothing about what broke: whether it is the same failure the mark does not know, and
 * the hint has no right to promise it.
 */
export function serviceRepeatHint(repeat: ServiceRequestRepeatDto): string {
  return `По этому аппарату есть другие заявки в пределах ${daysWithin(repeat.windowDays)}`;
}

/** The same number for the line of the card, where the label already says "other": «2 в пределах 30 дней». */
export function serviceRepeatSummary(repeat: ServiceRequestRepeatDto): string {
  return `${repeat.count} в пределах ${daysWithin(repeat.windowDays)}`;
}

/**
 * The label of the list filter: «Есть другие за 30 дней».
 *
 * The number is taken from the page itself — a row with the mark carries its `windowDays` — so the
 * label does not lie when the server runs with another window; before any row arrives (or when
 * none carries the mark) it falls back on the code default of contracts.
 */
export function serviceRepeatFilterLabel(rows: readonly ServiceRequestDto[]): string {
  const windowDays =
    rows.find((row) => row.repeat !== undefined)?.repeat?.windowDays ??
    SERVICE_REQUEST_REPEAT_WINDOW_DEFAULT_DAYS;
  return `Есть другие за ${daysLabel(windowDays)}`;
}
