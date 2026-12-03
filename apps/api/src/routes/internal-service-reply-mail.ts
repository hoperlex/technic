import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { config } from '../config';
import { err } from '../lib/errors';
import {
  bumpReplyMailStuck,
  intakeReplyLetter,
  isReplyMailPause,
  readReplyMailCursor,
} from '../services/service-reply-mail/intake';

/**
 * The internal routes of the reply intake (ADR 0258): the worker asks for the mailbox's cursor and
 * hands over a letter. Two routes and no more — the worker does not parse mail, does not read the
 * database and does not decide what a letter is; the same split as the device mailbox
 * (`internal-device-mail.ts`), for the same reason: what a letter becomes depends on the portal's
 * rights, requests and dictionaries, and a second copy of them in the worker would diverge
 * silently.
 *
 * ACCESS IS THE SHARED SECRET, not an account: nobody acts for a letter. `/internal` is not proxied
 * outside (`deploy/nginx/spa.conf`), which is the second fence.
 */

/** The same check as the other internal routes; one `if`, kept local rather than made a module. */
function assertInternalToken(req: FastifyRequest): void {
  const expected = config.mail.internalToken;
  if (!expected) throw err.unauthorized('Внутренний доступ не настроен');
  const got = req.headers['x-internal-token'];
  if (typeof got !== 'string' || got !== expected) {
    throw err.unauthorized('Недействительный внутренний токен');
  }
}

/**
 * The body limit of a letter: the cap on the letter itself, grown by the base64 overhead (four
 * bytes for every three) and a margin for the field names and the JSON around it. A limit equal to
 * the cap would refuse a lawful letter that is close to it before the database sees a row — and a
 * refusal of that kind leaves no trace in the log.
 */
const JSON_ENVELOPE_SLACK = 64 * 1024;
const REPLY_MAIL_BODY_LIMIT =
  Math.ceil(config.serviceReplyMail.maxSizeBytes / 3) * 4 + JSON_ENVELOPE_SLACK;

const cursorQuery = z.object({
  account: z.string().min(1).max(100).default(config.serviceReplyMail.account),
  /** Why the last visit could not read the mailbox; named once, then forgotten by the worker. */
  mailboxError: z.string().max(500).optional(),
});

const messageBody = z.object({
  account: z.string().min(1).max(100),
  uidValidity: z.coerce.number().int().nonnegative(),
  uid: z.coerce.number().int().nonnegative(),
  size: z.coerce.number().int().nonnegative(),
  messageIdHeader: z.string().max(998).optional(),
  dateHeader: z.string().max(200).nullable().optional(),
  /**
   * What the mailbox's envelope says. Used only for a letter whose body was never downloaded: the
   * administrator's list then still shows who wrote and what about.
   */
  subject: z.string().max(998).optional(),
  fromAddress: z.string().max(320).optional(),
  /** The whole letter; absent together with `skipReason` — the one over the cap. */
  rawBase64: z.string().optional(),
  skipReason: z.enum(['too_large']).optional(),
});

type MessageBody = z.infer<typeof messageBody>;

export default async function internalServiceReplyMailRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();

  /**
   * THE SECRET IS CHECKED BEFORE THE BODY IS READ. Fastify runs `onRequest` ahead of parsing and
   * validation, and that order matters twice here. The error hook below writes to the database (the
   * stuck counter, the mailbox's row), and a schema-validation error reaches it BEFORE the handler
   * — so a check that lived only in the handler would let a caller with no secret and an invalid body
   * close a letter as `processing_failed`. And the body is up to ~28 MB of base64, which is buffered
   * and parsed before any handler runs.
   *
   * Registered before the routes, so it covers both. The two handlers keep their own call of the
   * same function: it is one line, it costs nothing, and a route added to this plugin later by
   * someone who forgot the hook is still closed.
   */
  app.addHook('onRequest', async (req) => {
    assertInternalToken(req);
  });

  /**
   * THE STUCK COUNTER GROWS HERE, in the route's error hook and in a transaction of its own — the
   * handler's rolled back and took the counter with it. A refusal that does not distinguish the
   * letter does not count: a pause (the storage is down), a closed door (401/403) and a rate limit
   * (429). Counting a wrong secret would close the first innocent letter right after the secret is
   * fixed — punishing it for somebody else's trouble.
   */
  app.addHook('onError', async (req, _reply, error) => {
    if (isReplyMailPause(error)) return;
    const status = Number((error as { statusCode?: number }).statusCode ?? 500);
    if (status === 401 || status === 403 || status === 429) return;
    const body = req.body as Partial<MessageBody> | undefined;
    if (!body || typeof body.account !== 'string') return;
    const uidValidity = Number(body.uidValidity);
    const uid = Number(body.uid);
    if (!Number.isInteger(uidValidity) || !Number.isInteger(uid)) return;
    const reason = `${(error as { code?: string }).code ?? error.name}: ${error.message}`;
    try {
      await bumpReplyMailStuck(body.account, BigInt(uidValidity), BigInt(uid), reason);
    } catch (e) {
      // The counter is a safety net, not the intake: its failure must not replace the error that
      // brought us here.
      req.log.error({ err: e }, 'Счётчик застревания ответа по почте не обновился');
    }
  });

  r.get('/cursor', { schema: { querystring: cursorQuery } }, async (req) => {
    assertInternalToken(req);
    const state = await readReplyMailCursor(req.query.account, req.query.mailboxError);
    const num = (value: bigint | null): number | null => (value === null ? null : Number(value));
    return {
      uidValidity: Number(state.uidValidity),
      lastUid: Number(state.lastUid),
      stuckUidValidity: num(state.stuckUidValidity),
      stuckUid: num(state.stuckUid),
      stuckAttempts: state.stuckAttempts,
    };
  });

  /**
   * Hand over a letter. `existed` in the answer is a letter taken before — a normal success: the
   * worker marks the letter processed AFTER this answer, never before, so a lost answer repeats the
   * letter and is answered `existed`, and nothing is lost.
   */
  r.post(
    '/messages',
    { bodyLimit: REPLY_MAIL_BODY_LIMIT, schema: { body: messageBody } },
    async (req) => {
      assertInternalToken(req);
      const raw =
        typeof req.body.rawBase64 === 'string' ? Buffer.from(req.body.rawBase64, 'base64') : null;
      const outcome = await intakeReplyLetter({
        account: req.body.account,
        uidValidity: BigInt(req.body.uidValidity),
        uid: BigInt(req.body.uid),
        size: req.body.size,
        messageIdHeader: req.body.messageIdHeader ?? '',
        dateHeader: req.body.dateHeader ?? null,
        subject: req.body.subject ?? '',
        fromAddress: req.body.fromAddress ?? '',
        raw,
        skipReason: req.body.skipReason ?? null,
      });
      return {
        outcome: outcome.outcome,
        status: outcome.status,
        reason: outcome.reason,
        lastUid: Number(outcome.lastUid),
      };
    },
  );
}
