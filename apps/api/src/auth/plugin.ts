import fp from 'fastify-plugin';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  AUTH_CHANGED_HEADER,
  BACKGROUND_HEADER,
  can,
  type Permission,
  type SessionMethod,
} from '@technic/contracts';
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
import { recheckSsoSession } from '../services/sso/recheck';
import { loadPrincipal, type Principal } from './principal';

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
 * The portal session a request was authenticated by (ADR 0261). The routes that must act on the
 * session (`/auth/me`, change-password) read it here instead of looking the cookie up a second
 * time.
 */
export interface RequestPortalSession {
  id: string;
  /** How the session was opened (ADR 0266): `/auth/me` reports it and the su10 paths branch on it. */
  method: SessionMethod;
  /** The version the row had been told about when this request read it. */
  reportedAuthVersion: number;
  /** The deadline the browser's cookies must carry: moved forward when this request wrote the slide. */
  idleExpiresAt: Date;
}

declare module 'fastify' {
  interface FastifyRequest {
    principal: Principal | null;
    /** `null` on a route that did not authenticate; every authenticated request has a session. */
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
 * The slide of the idle deadline (ADR 0261, decision 1), with its cookies: written at most once a
 * minute per session, and only then are both cookies set again, because the browser's copies expire
 * at the old deadline. Returns the deadline the cookies now carry.
 */
async function slidePortalSession(
  reply: FastifyReply,
  row: PortalSessionRow,
  rawToken: string,
  now: Date,
  background: boolean,
): Promise<Date> {
  // A su10 session slides only on a request somebody is waiting for (plan §4: last activity is
  // written by requests not marked as background), so an abandoned tab cannot keep it alive. A
  // password session is extended by any request, as before.
  if (background && row.method === 'sso') return row.idleExpiresAt;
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
 *  5. for a su10 session, the recheck against Keycloak (ADR 0266): the idle answer for a stale
 *     background request, the lease and the refresh grant when the last check is older than
 *     `OIDC_RECHECK_SEC`. It may revoke the session or refuse the request;
 *  6. the principal;
 *  7. the slide of the idle deadline (throttled, and the cookies are set again when it was written);
 *  8. `X-Auth-Changed` when the rights are newer than the tab's last report.
 *
 * A refused request writes nothing: every refusal is thrown before step 7 — except the recheck's own
 * writes, which are its verdict (a revocation, the lease, the new check time).
 *
 * **The epoch does not apply.** `AUTH_EPOCH_SINCE` kills access tokens; this path has none (ADR
 * 0157, decision 5).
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

  // The su10 recheck is the only step that talks to another server, so it comes after every check
  // that needs no network: a request from another site or without CSRF never costs Keycloak a call.
  const background = req.headers[BACKGROUND_HEADER.toLowerCase()] === '1';
  // `GET /auth/me` is the session check itself: the tab asks it to learn whether it is signed in, so
  // answering it with `idle` would tell a live session that it is not. It is still not an action —
  // `background` stays as the request marked it, and the idle deadline does not slide for it.
  const isSessionCheck = req.method === 'GET' && req.routeOptions?.url === '/api/v1/auth/me';
  if (row.method === 'sso') {
    await recheckSsoSession(row, { now, background, exemptFromIdle: isSessionCheck });
  }

  const principal = await loadPrincipal(row.userId);
  if (!principal) throw err.unauthorized('Сессия недействительна');

  const idleExpiresAt = await slidePortalSession(reply, row, rawToken, now, background);

  // The tab learns of a rights change without waiting for a 401. The request is never refused for
  // it: with a session read on every request the rights used here are already the fresh ones.
  if (principal.authVersion > row.reportedAuthVersion) reply.header(AUTH_CHANGED_HEADER, '1');

  req.portalSession = {
    id: row.id,
    method: row.method as SessionMethod,
    idleExpiresAt,
    reportedAuthVersion: row.reportedAuthVersion,
  };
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
      /*
       * Since stage 1b (ADR 0261, decisions 5 and 10) the access token is not a credential any more:
       * a request that carries `Authorization: Bearer` is refused, and it never falls back to the
       * cookie. Falling back would let a client that still sends the header look signed in by its
       * cookie and hide that it is a stale bundle; and an old tab is shown the refusal, not served.
       * Stage 1c removes the token code (`tokens.ts`) and its signing keys.
       */
      if (req.headers.authorization?.startsWith('Bearer ')) {
        throw err.bearerRefused();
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
