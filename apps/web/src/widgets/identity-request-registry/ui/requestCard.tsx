import type { IdentityRequestDto } from '@technic/contracts';
import type { ActionSheetItem, CardConfig } from '@shared/ui';
import { decisionText, hintsCell, loginsCell, nameCell, originTag } from './requestPresentation';

/** The phone card: the same facts as the table row, with the actions in the sheet. */
export function identityRequestCard(
  actionsFor: (request: IdentityRequestDto) => ActionSheetItem[],
): CardConfig<IdentityRequestDto> {
  return {
    title: nameCell,
    badge: originTag,
    primary: (request) => request.email,
    lines: [
      loginsCell,
      (request) => (request.hints.length > 0 ? hintsCell(request) : null),
      (request) => decisionText(request) || null,
    ],
    actions: actionsFor,
  };
}
