import fp from 'fastify-plugin';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { AUTH_CHANGED_HEADER, can, type Permission } from '@technic/contracts';
import { config } from '../config';
import {
  assertCookieOrigin,
  assertCsrfToken,
  assertExpectedUser,
  assertSameSiteFetch,
  isUnsafeMethod,
  readPortalSessionCookie,
  setPortalSessionCookies,
} from '../lib/cookies';
import { err } from '../lib/errors';
import {
  findPortalSessionByToken,
  portalSessionRefusal,
  touchPortalSession,
  type PortalSessionRow,
} from './portal-sessions';
import { loadPrincipal, type Principal } from './principal';
import { verifyAccessToken } from './tokens';

/**
 * Страж маршрута с пометкой о том, чем именно он проверяет доступ. Пометка нужна не коду,
 * а тесту `test/route-authorization.test.ts`: по ней видно, что у маршрута есть осознанная
 * проверка прав, а не забытая. Забыть её — единственный способ выдать доступ всем ролям
 * сразу, и без пометки такой маршрут ничем не отличается от намеренно открытого.
 *
 * Три написания пометки, по одному на каждый вид стража:
 *
 * - `<право>` — одно право (`requirePermission`); конъюнкция записывается несколькими стражами,
 *   и в пометках маршрута их видно по одному;
 * - `anyOf:<право>|<право>[|…]` — «хотя бы одно из перечисленных» (`requireAnyPermission`).
 *   Права перечислены **все**: пометкой «одно из прав» без имён сверка с манифестом стала бы
 *   неполной — маршрут, у которого страж молча оброс третьим правом, выглядел бы прежним;
 * - `handler:<причина>` — решает обработчик по самой записи (`authorizeInHandler`).
 *
 * Разбирают пометку тесты (`route-authorization`, `access-manifest`), и разбирают её по этим же
 * префиксам — своими литералами, а не импортом отсюда: ожидание, взятое из проверяемого кода,
 * сходилось бы с ним всегда.
 */
export type AuthzGuard = ((req: FastifyRequest) => Promise<void>) & { authz: string };

/**
 * The portal session a request was authenticated by (ADR 0261); `null` for a Bearer request. The
 * routes that must act on the session (`/auth/me`, change-password) read it here instead of looking
 * the cookie up a second time.
 */
export interface RequestPortalSession {
  id: string;
  /** The version the row had been told about when this request read it. */
  reportedAuthVersion: number;
  /** The deadline the browser's cookies must carry: moved forward when this request wrote the slide. */
  idleExpiresAt: Date;
}

declare module 'fastify' {
  interface FastifyRequest {
    principal: Principal | null;
    portalSession: RequestPortalSession | null;
  }
  interface FastifyInstance {
    authenticate: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
    /** Проверка права по матрице (ADR 0021, 0038: роль + тип контрагента) — до обработчика. */
    requirePermission: (permission: Permission, message?: string) => AuthzGuard;
    /**
     * Маршрут, открытый субъекту с **любым одним** из перечисленных прав. Заведён под ходы
     * исполнителя заявки на обслуживание: они закрыты правом стороны (`serviceRequests.status`
     * либо `.estimate`), а поимённому исполнителю дугу открывает назначение вместе с
     * `serviceRequests.execute` — ни того, ни другого права у него нет и быть не должно.
     *
     * Страж отвечает только на вопрос «может ли этот субъект вообще работать с этой ручкой».
     * Какая дуга ему доступна на самой заявке, решает коридор контрактов — держатель
     * `serviceRequests.execute`, не назначенный на неё, получает отказ шагом позже.
     *
     * Не меньше двух прав: дизъюнкция из одного — это `requirePermission`, записанный так, что в
     * манифесте его не отличить от настоящего выбора.
     */
    requireAnyPermission: (
      permissions: readonly [Permission, Permission, ...Permission[]],
      message?: string,
    ) => AuthzGuard;
    /**
     * Маршрут, доступный любому вошедшему: право зависит от самой записи и проверяется в
     * обработчике (файл виден тому, кому видна его заявка). Причина указывается явно.
     */
    authorizeInHandler: (reason: string) => AuthzGuard;
  }
}

/** Достаёт принципала или бросает 401 (для использования в хендлерах). */
export function requirePrincipal(req: FastifyRequest): Principal {
  if (!req.principal) throw err.unauthorized();
  return req.principal;
}

/**
 * Authenticates by the access token: the path of old tabs, untouched by the cookie session. A
 * session cookie that comes with it is ignored and CSRF does not apply — a Bearer header is not
 * ambient, a page of another site cannot make the browser send it (ADR 0261, decision 5.1).
 */
async function authenticateBearer(req: FastifyRequest, header: string): Promise<void> {
  const token = header.slice('Bearer '.length).trim();
  let payload;
  try {
    payload = await verifyAccessToken(token);
  } catch {
    throw err.unauthorized('Недействительный токен');
  }
  /*
   * Token epoch (`docs/maintenance-mode-plan.md`, R3 and §4.2). The check does the same work as `av`
   * below — it revokes what was issued — but it acts ALWAYS, not only in a maintenance window:
   * zeroing access is useful on its own, and tying it to the portal state in code is not needed.
   *
   * It stands before the principal is read because it needs nothing but the token: when the window
   * is lifted, every tab of the portal arrives at once with dead tokens, and paying a database query
   * for each to get an answer that is already known is not worth it.
   *
   * **The boundary is "less than or equal", and that is not decoration.** `iat` is measured in whole
   * seconds: with a strict `<` a token issued in the same second the epoch was raised would stay
   * alive — and that is exactly the second in which the operator closes the portal. The other side
   * of the same coin lies on the team's side: a new `api` must not start in the epoch's second, or
   * its very first token is rejected here and the tab goes round "401 → refresh → 401".
   *
   * **A token that cannot be dated is rejected with the old ones**: letting it through would leave
   * alive exactly the tokens the epoch was raised for. This is asked only when an epoch is set: at
   * the default `0` there is no epoch at all, there is nothing to compare with, and a new reason
   * for 401 where nobody declared a reset must not appear — the default has to leave the guard's
   * behaviour unchanged to the last branch.
   */
  if (config.auth.epochSince > 0) {
    if (typeof payload.iat !== 'number' || payload.iat <= config.auth.epochSince) {
      throw err.unauthorized('Доступ обновлён — войдите заново');
    }
  }
  const principal = await loadPrincipal(payload.sub);
  if (!principal) throw err.unauthorized('Сессия недействительна');
  if (principal.authVersion !== payload.av) {
    throw err.unauthorized('Токен устарел — войдите заново');
  }
  req.principal = principal;
}

/**
 * The slide of the idle deadline (ADR 0261, decision 1), with its cookies: written at most once a
 * minute per session, and only then are both cookies set again, because the browser's copies expire
 * at the old deadline. Returns the deadline the cookies now carry. Shared by `authenticate` and the
 * access-token mint of `/auth/refresh`, which is a cookie request too.
 */
export async function slidePortalSession(
  reply: FastifyReply,
  row: PortalSessionRow,
  rawToken: string,
  now: Date,
): Promise<Date> {
  const slid = await touchPortalSession(row, now);
  if (!slid) return row.idleExpiresAt;
  setPortalSessionCookies(reply, { id: row.id, token: rawToken, idleExpiresAt: slid });
  return slid;
}

/**
 * Authenticates by the session cookie (ADR 0261, decision 5.2), in this order:
 *
 *  1. the checks that need no row — `Sec-Fetch-Site` for every method, the exact `Origin` for unsafe
 *     ones — so a request from another site never reaches the database;
 *  2. cookie → row → revocation and both deadlines;
 *  3. `X-Expected-User`, when the tab sent one, against the user of the row: the cookie is shared by
 *     every tab of the browser, so only the server can tell that another account signed in since
 *     this tab loaded. It goes first after the lookup because everything after it would be done as
 *     the wrong account;
 *  4. for an unsafe method, `X-CSRF-Token`. It needs the session id, so it runs right after the
 *     lookup and before anything is written, which is what makes a refusal safe to retry;
 *  5. the principal, loaded exactly as the Bearer path loads it;
 *  6. the slide of the idle deadline (throttled, and the cookies are set again when it was written);
 *  7. `X-Auth-Changed` when the rights are newer than the tab's last report.
 *
 * A refused request writes nothing: every refusal is thrown before step 6.
 *
 * **The epoch does not apply.** `AUTH_EPOCH_SINCE` kills access tokens; this path has none, and the
 * refresh token survives a maintenance window by design (ADR 0157, decision 5).
 *
 * **No cookie is cleared on a 401.** The 401 may come from a race, not from a dead session: another
 * tab replaced the cookie (change-password, an exchange) and this request left with the old one.
 * Clearing here would delete the new cookie that tab just received. The web re-checks `/auth/me`
 * before it believes a 401 (ADR 0261, decision 9).
 */
async function authenticateSession(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const rawToken = readPortalSessionCookie(req);
  if (!rawToken) throw err.unauthorized();

  assertSameSiteFetch(req);
  const unsafe = isUnsafeMethod(req.method);
  if (unsafe) assertCookieOrigin(req);

  const row = await findPortalSessionByToken(rawToken);
  if (!row) throw err.unauthorized('Недействительная сессия');
  const now = new Date();
  const refusal = portalSessionRefusal(row, now);
  if (refusal) {
    // The reason is for the log only: the answer must not tell a stranger which half of a guess was right.
    req.log.info({ sessionId: row.id, reason: refusal }, 'Сессия портала не принята');
    throw err.unauthorized('Сессия недействительна');
  }

  // The tab's idea of its account is checked as soon as the row names the real one — before the
  // CSRF check, which the other tab's identical cookie would pass, and before anything is loaded.
  assertExpectedUser(req, row.userId);

  if (unsafe) assertCsrfToken(req, row.id);

  const principal = await loadPrincipal(row.userId);
  if (!principal) throw err.unauthorized('Сессия недействительна');

  const idleExpiresAt = await slidePortalSession(reply, row, rawToken, now);

  // The tab learns of a rights change without waiting for a 401. The request is never refused for
  // it: with a session read on every request the rights used here are already the fresh ones.
  if (principal.authVersion > row.reportedAuthVersion) reply.header(AUTH_CHANGED_HEADER, '1');

  req.portalSession = { id: row.id, idleExpiresAt, reportedAuthVersion: row.reportedAuthVersion };
  req.principal = principal;
}

export default fp(
  async (app) => {
    app.decorateRequest('principal', null);
    app.decorateRequest('portalSession', null);

    app.decorate('authenticate', async (req: FastifyRequest, reply: FastifyReply) => {
      /*
       * Idempotent: a principal already loaded for this request is the answer. A module guard that
       * must see the principal before validation authenticates in `preValidation` (the
       * mechanization lessor door, lessor receipt plan P11), and the route's own `authenticate` in
       * `preHandler` then must not load the session a second time — two reads could even disagree
       * if the account changed between them.
       */
      if (req.principal) return;
      const header = req.headers.authorization;
      // A Bearer header decides the path alone: a request that carries one never falls back to the
      // cookie, so the cookie session cannot be used to dodge the epoch or the `av` check.
      if (header?.startsWith('Bearer ')) {
        await authenticateBearer(req, header);
        return;
      }
      await authenticateSession(req, reply);
    });

    app.decorate('requirePermission', (permission: Permission, message?: string): AuthzGuard => {
      const guard = async (req: FastifyRequest) => {
        const p = requirePrincipal(req);
        if (!can(p, permission)) throw err.forbidden(message);
      };
      guard.authz = permission;
      return guard;
    });

    app.decorate(
      'requireAnyPermission',
      (
        permissions: readonly [Permission, Permission, ...Permission[]],
        message?: string,
      ): AuthzGuard => {
        const guard = async (req: FastifyRequest) => {
          const p = requirePrincipal(req);
          if (!permissions.some((permission) => can(p, permission))) throw err.forbidden(message);
        };
        // Права перечислены в пометке все до одного: по ней сверяется манифест доступа.
        guard.authz = `anyOf:${permissions.join('|')}`;
        return guard;
      },
    );

    app.decorate('authorizeInHandler', (reason: string): AuthzGuard => {
      const guard = async (req: FastifyRequest) => {
        requirePrincipal(req);
      };
      guard.authz = `handler:${reason}`;
      return guard;
    });
  },
  { name: 'auth' },
);
