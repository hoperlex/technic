import {
  IDENTITY_EMAIL_TAKEN_ERROR_CODE,
  KC_SYNC_FAILED_ERROR_CODE,
  KC_SYNC_UNAVAILABLE_ERROR_CODE,
  type IdentityEmailTakenDetailsDto,
} from '@technic/contracts';
import { isApiError } from '@shared/api';
import { errorMessage } from '@shared/lib';

/** Labels of the fields an administrator can get a refusal on while deciding a request. */
const IDENTITY_REQUEST_ERROR_LABELS: Record<string, string> = {
  userId: 'Пользователь',
};

export function identityRequestErrorMessage(error: unknown): string {
  return errorMessage(error, IDENTITY_REQUEST_ERROR_LABELS);
}

/**
 * The 409 of «Создать пользователя»: the address belongs to a live account, so the next step is
 * «Привязать к существующему», not a retry.
 */
export function isIdentityEmailTaken(error: unknown): boolean {
  return (
    isApiError(error) && error.status === 409 && error.code === IDENTITY_EMAIL_TAKEN_ERROR_CODE
  );
}

/**
 * The id of the account that holds the address, from the refusal's typed `details`
 * (`IdentityEmailTakenDetailsDto`). Still read as untrusted: a missing id only means the picker
 * opens without a preselected account, and the offer itself does not depend on it.
 */
export function identityEmailTakenUserId(error: unknown): string | null {
  if (!isApiError(error) || typeof error.details !== 'object' || error.details === null) {
    return null;
  }
  const { userId } = error.details as Partial<IdentityEmailTakenDetailsDto>;
  return typeof userId === 'string' && userId !== '' ? userId : null;
}

/**
 * What a failed sync says, quietly. The tab works without Keycloak: «not configured» and «could not
 * read the group» are facts about the su10 side, shown as a note under the toolbar and never as a
 * modal or a red toast — the list below is still valid and nothing was changed by the pass.
 */
export function syncNoteOf(error: unknown): string {
  if (isApiError(error) && error.code === KC_SYNC_UNAVAILABLE_ERROR_CODE) {
    return 'Сверка с su10 не подключена: заявки появляются, когда человек входит через единый вход.';
  }
  if (isApiError(error) && error.code === KC_SYNC_FAILED_ERROR_CODE) {
    // A partly failed pass names its phases in the server's own text («Проход выполнен не полностью:
    // сбоев N (…). Остальное применено…»): that is the news, and the generic line would hide it.
    // Without a text of its own (the transport's default stands for «none») the group could not be
    // read at all, and nothing was changed.
    if (error.message !== '' && error.message !== 'Ошибка запроса') return error.message;
    return 'Не удалось проверить доступы в su10 — список показан по последней сверке. Попробуйте позже.';
  }
  return `Не удалось проверить доступы: ${identityRequestErrorMessage(error)}`;
}
