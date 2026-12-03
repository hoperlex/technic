import type { Dayjs } from 'dayjs';
import {
  serviceRequestConsumablesAreOurs,
  type CompleteServiceRequestInput,
  type ServiceRequestDto,
} from '@technic/contracts';
import {
  consumableFactIssue,
  consumableFactPayload,
  consumableFactRows,
  type ConsumableFactRow,
} from '@entities/service-request';

const DATE = 'YYYY-MM-DD';

/**
 * What the window closes, one of three, and exactly one (ADR 0257, section 3).
 *
 * - `repair` — every repair, whoever carries it: a date and optional words, no money. The
 *   estimate rows, the act discount and the computed total left the window with the estimate
 *   circle, and the closing-document bar left with the documents; what an executor does here is
 *   the plain completion the server now has (section 2, decision 2);
 * - `consumable` — what was issued from the warehouse (R3, §6.2), no estimate at all;
 * - `supplied` — a consumables request with a contractor on it: the warehouse does not move
 *   (workflow-fixes plan Р8), so there are no issue rows to fill in, only the date and words.
 *
 * Only an old consumables request is kept apart: the question is the contracts function
 * `serviceRequestConsumablesAreOurs`, the one the server's closing branch asks, so the window
 * never asks for rows the server will not take.
 */
export type CompleteMode = 'repair' | 'consumable' | 'supplied';

export function completeMode(request: ServiceRequestDto): CompleteMode {
  if (request.kind !== 'consumable') return 'repair';
  return serviceRequestConsumablesAreOurs({
    kind: request.kind,
    serviceCounterpartyId: request.service?.id ?? null,
  })
    ? 'consumable'
    : 'supplied';
}

/**
 * The window's state, held by the antd form. Every mode keeps every key: the store is reset from
 * one shape whichever branch is on screen, so the body below never meets an absent value.
 */
export interface CompleteFormValues {
  completedOn: Dayjs;
  lines: ConsumableFactRow[];
  comment: string;
}

/**
 * The state a freshly opened window starts from. The consumable default "as much as was asked" is
 * set HERE, by the form (R3): the server does not write anything off the warehouse on the client's
 * silence and answers 422 «нет отметки о выдаче».
 */
export function completeFormValues(request: ServiceRequestDto, today: Dayjs): CompleteFormValues {
  return {
    completedOn: today,
    lines: consumableFactRows(request.consumables),
    comment: '',
  };
}

/**
 * The closing body. Pinned by `test/service-complete-body.test.tsx`: the key order and the
 * `consumables` key left out (as `undefined`) for every mode but one are what the server receives.
 *
 * `items: []` is not "nothing to send" but the LAWFUL body: the schema field is still required
 * (bundles of the previous contract send rows there), and the server ignores any rows it is given
 * (section 2, decision 2). The portal never sends rows, a discount or the document override: the
 * rows of a historical estimate would otherwise be read as the fact of this closing.
 */
export function completeBody(
  values: CompleteFormValues,
  mode: CompleteMode,
  version: number,
): CompleteServiceRequestInput {
  return {
    completedOn: values.completedOn.format(DATE),
    items: [],
    consumables: mode === 'consumable' ? consumableFactPayload(values.lines) : undefined,
    // The schema's default made explicit: the output type of a field with a default is required.
    adjustmentReason: '',
    comment: values.comment.trim(),
    version,
  };
}

/**
 * The first fault, for the line under the window. Only consumables have one: the date is preset
 * and the comment is optional, so a repair has nothing to check.
 */
export function completeIssue(values: CompleteFormValues, mode: CompleteMode): string | null {
  return mode === 'consumable' ? consumableFactIssue(values.lines) : null;
}
