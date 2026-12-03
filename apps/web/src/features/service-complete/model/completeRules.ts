import type { FormRule } from 'antd';
import { consumableFactIssue, type ConsumableFactRow } from '@entities/service-request';

/*
 * Form rules of the close-works window. The one rule left is the consumables line: the estimate
 * rows, the discount and the total are gone with the estimate circle (ADR 0257, section 2).
 *
 * The rule asks the check of the consumables model and only turns its answer into a verdict. No
 * condition is written here — the same check also names the first fault under the window
 * (`completeIssue`), and a condition copied into a rule would disagree with that line silently.
 *
 * A rule, not a `message.warning` (ADR 0094): the reason lands under the field at fault, the
 * window scrolls to it and flashes, and every fault is raised at once instead of one per click.
 */

const verdict = (issue: string | null): Promise<void> =>
  issue ? Promise.reject(new Error(issue)) : Promise.resolve();

/** One consumable line, by the contracts' discrepancy rule that the server and `CHECK` share. */
export const consumableLineRule: FormRule = {
  validator: (_, line: ConsumableFactRow) => verdict(consumableFactIssue([line])),
};
