import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  SERVICE_REPLY_MAIL_NOTE_MAX,
  canHandleUnmatchedServiceMail,
  type ServiceReplyMailAttachResultDto,
  type ServiceReplyMailLetterDto,
  type ServiceReplyMailLetterPageDto,
  type ServiceReplyMailSummaryDto,
} from '@technic/contracts';
import { requirePrincipal } from '../auth/plugin';
import type { Principal } from '../auth/principal';
import { err } from '../lib/errors';
import {
  attachUnmatchedLetter,
  discardUnmatchedLetter,
  listUnmatchedLetters,
  loadReplyMailSummary,
  loadUnmatchedLetter,
} from '../services/service-reply-mail/letters';

/**
 * THE LIST OF UNMATCHED REPLY LETTERS (ADR 0258, the list section): letters the intake could not
 * place in a discussion, for a person to attach to a request or throw away.
 *
 * ITS OWN PREFIX, NOT `/service-requests/…`. A letter has no request yet — finding one is the whole
 * work — and an address that starts with a request would promise the opposite. The same reason put
 * the device mailbox's queue outside the equipment's address.
 *
 * THE DOOR IS TWO LOCKS, and the second is the real one. The route guard is the module's read right
 * (`serviceRequests.read`): it only says «this person works in the module at all», the same for
 * every route here, so a person with no module access gets the guard's refusal and not the
 * handler's. Who may touch the letters is `canHandleUnmatchedServiceMail` — the administrator and
 * the holder of «Ведение», never a contractor — asked FIRST in every handler, before any read, so
 * that a refused person learns nothing from the answer's shape. The permission that fits best
 * (`serviceRequests.status`) is the contractor's as well, and a code of an assigned set is not a
 * permission, which is why the guard cannot be the whole question. The portal asks the same
 * predicate to decide whether the tab exists.
 *
 * THE GATE IS NOT THE AREA. «Ведение» keeps the area of its role, so the service reads every letter
 * through `visibleLetterWhere` (a letter naming a request outside the reader's area does not exist
 * for him — 404, and not counted in his badge); the handlers pass the principal for that.
 *
 * NO OPEN-ENDED SEARCH, NO RAW DOWNLOAD. The operator reads the text the intake extracted and the
 * names of the attachments; the raw letter is never handed to the browser (it is an unscreened
 * file from a stranger, kept for retention and for the attach, nothing else).
 */

/** Part of the refusal's text the access sweep matches: the rule lives in the handler. */
export const UNMATCHED_MAIL_REFUSAL = 'Нераспознанные письма разбирает ведущий заявки';

function assertCanHandle(p: Principal): void {
  if (!canHandleUnmatchedServiceMail(p)) {
    throw err.forbidden(`${UNMATCHED_MAIL_REFUSAL}: администратор или «Ведение»`);
  }
}

const idParams = z.object({ id: z.string().uuid() });

const listQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
});

/** Trimmed, optional: an empty note is the same as none. */
const noteSchema = z.string().trim().max(SERVICE_REPLY_MAIL_NOTE_MAX).default('');

const attachBody = z
  .object({
    requestNumber: z.number().int().min(1).max(999_999_999),
    note: noteSchema,
  })
  .strict();

const discardBody = z.object({ note: noteSchema }).strict();

export default async function serviceReplyMailLetterRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const auth = { preHandler: [app.authenticate, app.requirePermission('serviceRequests.read')] };

  /**
   * The badge and the tab's existence in one cheap read. Declared before `/:id` so that the word is
   * not taken for an identifier.
   */
  r.get('/summary', auth, async (req): Promise<ServiceReplyMailSummaryDto> => {
    const p = requirePrincipal(req);
    assertCanHandle(p);
    return loadReplyMailSummary(p);
  });

  r.get(
    '/',
    { ...auth, schema: { querystring: listQuery } },
    async (req): Promise<ServiceReplyMailLetterPageDto> => {
      const p = requirePrincipal(req);
      assertCanHandle(p);
      return listUnmatchedLetters(p, req.query);
    },
  );

  r.get(
    '/:id',
    { ...auth, schema: { params: idParams } },
    async (req): Promise<ServiceReplyMailLetterDto> => {
      const p = requirePrincipal(req);
      assertCanHandle(p);
      return loadUnmatchedLetter(p, req.params.id);
    },
  );

  /**
   * Attach the letter to the request whose number the operator gives. The refusals are the
   * neighbours' codes: 404 no such request, 403 outside the scope, 409 closed (`chat_frozen`) or the
   * letter already decided (`service_reply_mail_handled`) or its raw gone / unreadable, 422 nothing
   * to attach.
   */
  r.post(
    '/:id/attach',
    { ...auth, schema: { params: idParams, body: attachBody } },
    async (req): Promise<ServiceReplyMailAttachResultDto> => {
      const p = requirePrincipal(req);
      assertCanHandle(p);
      return attachUnmatchedLetter(p, req.params.id, req.body);
    },
  );

  r.post(
    '/:id/discard',
    { ...auth, schema: { params: idParams, body: discardBody } },
    async (req): Promise<{ id: string }> => {
      const p = requirePrincipal(req);
      assertCanHandle(p);
      return discardUnmatchedLetter(p, req.params.id, req.body.note);
    },
  );
}
