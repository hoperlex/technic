import type { MailOutcome } from '@technic/contracts';
import { config } from '../../config';
import type { db } from '../../db/client';
import { queueMail } from '../mail';
import { SSO_ACCESS_GRANTED_SUBJECT, ssoAccessGrantedContent } from '../mail-auth';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * The letter «Доступ открыт» (owner decision D11, ADR 0266): «Создать пользователя» and «Привязать»
 * tell the person that they can sign in through su10. The automatic link and a rejection send
 * nothing, so they never reach this function.
 *
 * Queued in the transaction of the decision it reports, like the other letters about an account
 * (`queueAccessMail` in `routes/users.ts`): «linked without a letter» and «a letter about a link
 * that was rolled back» are equally wrong, and only one transaction rules both out.
 *
 * **The outcome tells the administrator what happened**, because the letter is a promise to a
 * person: `queued`; `mail_disabled` when the letter was wanted and su10 sign-in exists but the
 * portal's mail is off (the administrator must tell the person by other means); and
 * `not_requested` both when nobody asked and when su10 sign-in itself is not configured — then
 * there is no button for a letter to point at, and saying «письмо не ушло» would be noise.
 *
 * The dedupe key is the link, not the account: the same person unlinked and linked again is a new
 * fact with its own letter, while a retried request for the same link must not send two.
 */
export async function queueSsoAccessGranted(
  tx: Tx,
  input: { requested: boolean; linkId: string; userId: string; email: string },
): Promise<MailOutcome> {
  if (!input.requested) return 'not_requested';
  if (!config.sso.oidc.configured) return 'not_requested';
  if (!config.mail.enabled) return 'mail_disabled';
  await queueMail(
    {
      kind: 'sso_access_granted',
      dedupeKey: `sso-access-granted:${input.linkId}`,
      to: input.email,
      subject: SSO_ACCESS_GRANTED_SUBJECT,
      content: ssoAccessGrantedContent(),
      userId: input.userId,
      entityType: 'user',
      entityId: input.userId,
    },
    { tx },
  );
  return 'queued';
}
