import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { and, eq, isNull } from 'drizzle-orm';
import {
  AUTH_CHANGED_HEADER,
  type CaptchaConfig,
  changePasswordSchema,
  EMAIL_VERIFICATION_ENABLED,
  isPermission,
  isPersonScopedRole,
  loginSchema,
  NEUTRAL_MAIL_RESPONSE,
  passwordResetConfirmSchema,
  passwordResetRequestSchema,
  registerSchema,
  resendVerificationSchema,
  verifyEmailSchema,
} from '@technic/contracts';
import { config } from '../config';
import { db } from '../db/client';
import { counterparties, persons, users } from '../db/schema';
import { AppError, err } from '../lib/errors';
import { writeAudit } from '../lib/audit';
import {
  assertCookieOrigin,
  assertSameSiteFetch,
  clearPortalSessionCookies,
  clearRefreshCookie,
  readPortalSessionCookie,
  readRefreshCookie,
  setPortalSessionCookies,
  setRefreshCookie,
} from '../lib/cookies';
import { hashPassword, verifyPassword } from '../auth/password';
import { verifyCaptcha } from '../auth/captcha';
import { signAccessToken } from '../auth/tokens';
import {
  exchangeRefreshForPortalSession,
  findRefreshTokenOwner,
  issueSignInSessions,
  RefreshInFlightError,
  RefreshTokenRefused,
  revokeAllForUser,
  revokeSessionsOnLogout,
  rotateRefreshSession,
} from '../auth/sessions';
import {
  findPortalSessionByToken,
  markReportedAuthVersion,
  portalSessionRefusal,
} from '../auth/portal-sessions';
import { loadPrincipal, type Principal } from '../auth/principal';
import { requirePrincipal, slidePortalSession } from '../auth/plugin';
import { makeAuthUser } from '../auth/session-user';
import {
  approvalDepartmentIdsExpr,
  approvalDepartmentObjectIdsExpr,
  constructionObjectIdsExpr,
  departmentIdsExpr,
  departmentObjectIdsExpr,
  grantCodesExpr,
  grantPermissionsExpr,
  systemAddonsOf,
} from '../services/user-scopes';
import { enabledFeatures } from '../services/feature-flags';
import { assertEmailFree, asEmailConflict } from '../services/user-email';
import { assertMailEnabled, queueMail } from '../services/mail';
import {
  consumeEmailToken,
  issueEmailToken,
  lastIssuedAt,
  revokeEmailTokens,
} from '../services/email-tokens';
import {
  PASSWORD_CHANGED_SUBJECT,
  passwordChangedContent,
  passwordResetContent,
  RESET_SUBJECT,
  VERIFY_SUBJECT,
  verifyEmailContent,
} from '../services/mail-auth';

/**
 * Учётка вместе с типом её контрагента: права портал считает по паре «роль + тип» (ADR 0038),
 * поэтому вход и смена пароля отдают тип так же, как его отдаёт `loadPrincipal`.
 *
 * Карточка человека здесь по той же причине: у роли `driver` от её живости зависит, пускать ли
 * учётку вовсе (ADR 0102, Р2), и вход обязан отвечать то же, что ответит `loadPrincipal`
 * следующему запросу.
 */
function userWithCounterpartyType() {
  return db
    .select({
      u: users,
      counterpartyType: counterparties.type,
      personDeletedAt: persons.deletedAt,
      constructionObjectIds: constructionObjectIdsExpr,
      departmentIds: departmentIdsExpr,
      departmentObjectIds: departmentObjectIdsExpr,
      // Visa departments (ADR 0245) — the same expressions as the principal's, so that sign-in
      // answers what `loadPrincipal` answers the next request.
      approvalDepartmentIds: approvalDepartmentIdsExpr,
      approvalDepartmentObjectIds: approvalDepartmentObjectIdsExpr,
      // Наборы вместо надстроек (ADR 0106, шаг 1c) — тем же выражением, что у принципала: вход
      // обязан отвечать то же, что ответит `loadPrincipal` следующему запросу.
      grantCodes: grantCodesExpr,
      // Права наборов — тем же выражением и по той же причине, что коды. Спрашиваются с шага
      // «сервер отдаёт эффективные права» (§10.1 плана): пометки рядом с ролью отвечают только за
      // два системных набора, а собранный администратором набор виден **исключительно** здесь —
      // без этого столбца вход и смена пароля посчитали бы права по обрезанному субъекту и ответили
      // бы не то, что ответит `/auth/me` следующим запросом.
      grantPermissions: grantPermissionsExpr,
    })
    .from(users)
    .leftJoin(counterparties, eq(users.counterpartyId, counterparties.id))
    .leftJoin(persons, eq(users.personId, persons.id));
}

const authRateLimit = { rateLimit: { max: 10, timeWindow: '1 minute' } };

/**
 * Регистрация ограничена жёстче входа: она создаёт запись и работу администратору, а живой
 * человек заводит учётку один раз. Пять попыток за десять минут с адреса — это про цену самой
 * операции, а не про перебор чего-либо: перебирать в капче больше нечего, челлендж целиком у
 * Яндекса.
 *
 * Второй смысл лимита — страховка на то время, когда SmartCaptcha недоступна. Серверная проверка
 * тогда идёт fail-open (план `docs/smart-captcha-plan.md`, §7): пропускает всех, потому что без
 * ответа сервиса бот от жертвы сбоя не отличается. В этом окне лимит остаётся единственным, что
 * стоит между роботом и очередью заявок администратора.
 */
const registerRateLimit = { rateLimit: { max: 5, timeWindow: '10 minutes' } };

/**
 * Ручку настройки спрашивают один раз на открытие формы — обновлять там больше нечего. 20/мин
 * оставлены с запасом: за сессию человек проходит через несколько форм (вход, регистрация,
 * «забыли пароль»), а кеш ответа портал сбрасывает на каждом сбое и спрашивает заново (§7).
 */
const captchaRateLimit = { rateLimit: { max: 20, timeWindow: '1 minute' } };

/**
 * Ручки, каждый вызов которых отправляет письмо на названный адрес. Ограничение жёстче обычного и
 * стоит на IP: письмо уходит не тому, кто просит, а владельцу ящика — и превратить портал в
 * рассыльщик по чужим адресам не должно получаться даже с разгаданной капчей.
 */
const mailRequestRateLimit = { rateLimit: { max: 5, timeWindow: '10 minutes' } };

/**
 * Одно письмо на учётку за пять минут. Второй уровень поверх лимита по IP: без него хватило бы
 * менять адрес выхода, чтобы завалить письмами один ящик.
 */
const RESEND_COOLDOWN_MS = 5 * 60_000;

async function throttledByAccount(userId: string, purpose: 'verify_email' | 'password_reset') {
  const last = await lastIssuedAt(userId, purpose);
  return last !== null && Date.now() - last.getTime() < RESEND_COOLDOWN_MS;
}

export default async function authRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const ctx = (req: FastifyRequest) => ({
    ip: req.ip,
    userAgent: req.headers['user-agent'],
  });

  /**
   * Клиентский ключ виджета SmartCaptcha. Своего челленджа портал больше не выдаёт: картинку,
   * подпись и одноразовость заменил внешний сервис, и с нашей стороны от ручки остался один ключ.
   *
   * Ключ отдаётся рантайм-ручкой, а не вшивается в бандл веба (план §3) по двум причинам. Первая:
   * смена ключа не требует пересборки фронта — обе переменные серверные и живут в `prod.env`.
   * Вторая, важнее: «включена ли капча» становится ОДНИМ решением сервера, общим и для формы, и
   * для проверки. Со вшитым в сборку ключом эти два решения разъезжаются молча — веб рисует
   * виджет, которого сервер не проверяет, или отправляет пустой токен туда, где его требуют.
   *
   * Пустая строка из конфигурации превращается здесь в `null`: в контракте (`CaptchaConfig`)
   * `null` — единственный признак «капча выключена», и отличать его от «поля в ответе нет» портал
   * обязан.
   */
  r.get('/captcha', { config: captchaRateLimit }, async (): Promise<CaptchaConfig> => {
    return { clientKey: config.captcha.clientKey || null };
  });

  r.post(
    '/register',
    { schema: { body: registerSchema }, config: registerRateLimit },
    async (req, reply) => {
      const {
        email,
        lastName,
        firstName,
        middleName,
        phone,
        password,
        requestedRole,
        requestedObject,
        requestedCompany,
        requestedComment,
        captchaToken,
      } = req.body;
      // Капча проверяется до всего остального — иначе `/register` работал бы справочником
      // «есть ли такой адрес в портале»: 409 на занятый email отличим от успеха. Порядок — часть
      // решения (ADR 0034, п. 10), и переход на SmartCaptcha его не отменяет: проверка стала
      // сетевой, но осталась первой.
      await verifyCaptcha(captchaToken, req.ip);
      // Регистрация без письма бессмысленна: подтвердить адрес будет нечем, а активировать
      // неподтверждённую заявку портал не даст. Отказ до записи, а не после — чтобы не заводить
      // учётку, которой не выбраться из состояния «ждёт подтверждения». С выключенным
      // подтверждением (EMAIL_VERIFICATION_ENABLED) письма нет и требовать почту не за что.
      if (EMAIL_VERIFICATION_ENABLED) assertMailEnabled();
      // Хеш считается до транзакции: argon2 занимает сотни миллисекунд, и держать на нём открытую
      // транзакцию незачем.
      const passwordHash = await hashPassword(password);
      let created;
      try {
        created = await db.transaction(async (tx) => {
          // Архивная учётка адрес не занимает (ADR 0063): отказ по заявке иначе закрывал бы
          // человеку повторную регистрацию навсегда.
          await assertEmailFree(tx, email);
          const [row] = await tx
            .insert(users)
            .values({
              email,
              lastName,
              firstName,
              middleName,
              // Телефон — по желанию (ADR 0043): пусто, если человек его не оставил.
              phone,
              passwordHash,
              isActive: false,
              // Роль не назначается: пожелание — подсказка администратору, а не право (ADR 0034).
              requestedRole,
              requestedObject,
              requestedCompany,
              requestedComment,
              // Подтверждение выключено (EMAIL_VERIFICATION_ENABLED): заявка сразу считается
              // подтверждённой. Иначе её нечем было бы активировать — и через неделю её закрыл бы
              // срок хранения неподтверждённых.
              emailVerifiedAt: EMAIL_VERIFICATION_ENABLED ? null : new Date(),
            })
            .returning({ id: users.id });

          // Токен и письмо — той же транзакцией (ADR 0072): заявка без письма оставила бы человека
          // ждать подтверждения, которое не придёт, а письмо без заявки вело бы в никуда.
          if (EMAIL_VERIFICATION_ENABLED) {
            const { token, expiresAt } = await issueEmailToken(
              {
                userId: row!.id,
                purpose: 'verify_email',
                ttlSeconds: config.mail.verifyTtl,
                requestedIp: req.ip,
              },
              { tx },
            );
            await queueMail(
              {
                kind: 'verify_email',
                // Метка выпуска, а не токен: ключ виден в журнале и в диагностике.
                dedupeKey: `verify:${row!.id}:${expiresAt.getTime()}`,
                to: email,
                subject: VERIFY_SUBJECT,
                content: verifyEmailContent(token),
                userId: row!.id,
                entityType: 'user',
                entityId: row!.id,
              },
              { tx },
            );
          }
          return row!;
        });
      } catch (e) {
        throw asEmailConflict(e);
      }
      await writeAudit({
        actorUserId: created!.id,
        action: 'user.register',
        entityType: 'user',
        entityId: created!.id,
        metadata: { requestedRole },
      });
      reply.code(201);
      return {
        ok: true,
        message: EMAIL_VERIFICATION_ENABLED
          ? 'Регистрация принята. Подтвердите адрес по ссылке из письма — после этого администратор сможет выдать доступ.'
          : 'Заявка на доступ принята. Администратор рассмотрит её и выдаст доступ.',
      };
    },
  );

  /**
   * Подтверждение адреса. Только POST: переход по ссылке из письма ничего не меняет сам по себе —
   * почтовые клиенты и антивирусы предварительно открывают ссылки, и GET-подтверждение срабатывало
   * бы до того, как письмо увидел человек.
   */
  r.post(
    '/verify-email',
    { schema: { body: verifyEmailSchema }, config: authRateLimit },
    async (req) => {
      const consumed = await db.transaction(async (tx) => {
        const row = await consumeEmailToken(req.body.token, 'verify_email', { tx });
        if (!row) return null;
        await tx
          .update(users)
          .set({ emailVerifiedAt: new Date(), updatedAt: new Date() })
          .where(and(eq(users.id, row.userId), isNull(users.deletedAt)));
        return row;
      });
      // Одинаковый отказ для несуществующей, просроченной и уже использованной ссылки: какая из
      // них «почти подошла», знать незачем.
      if (!consumed) {
        throw err.badRequest('Ссылка недействительна или устарела — запросите письмо заново');
      }
      await writeAudit({
        actorUserId: consumed.userId,
        action: 'auth.email_verified',
        entityType: 'user',
        entityId: consumed.userId,
      });
      return { ok: true, message: 'Адрес подтверждён. Дождитесь активации администратором.' };
    },
  );

  /**
   * Повторная отправка письма подтверждения. Ответ нейтральный: по нему нельзя узнать, есть ли
   * такая заявка, подтверждена ли она и существует ли адрес в портале вообще.
   */
  r.post(
    '/verify-email/resend',
    { schema: { body: resendVerificationSchema }, config: mailRequestRateLimit },
    async (req, reply) => {
      const { email, captchaToken } = req.body;
      // Капча — первой, до базы и до письма (ADR 0034, п. 10): без неё один запрос отправлял бы
      // письмо на любой названный адрес, а нейтральный ответ всё равно выдавал бы задержкой, есть
      // такая заявка или нет.
      await verifyCaptcha(captchaToken, req.ip);
      // Подтверждение выключено (EMAIL_VERIFICATION_ENABLED): слать нечего. Ответ прежний
      // нейтральный — ручка и так не различает «адреса нет» и «письмо ушло», и портал, где кнопки
      // уже не осталось, ничего нового по нему не узнает.
      if (!EMAIL_VERIFICATION_ENABLED) {
        reply.code(202);
        return { ok: true, message: NEUTRAL_MAIL_RESPONSE };
      }
      assertMailEnabled();

      const [user] = await db
        .select({ id: users.id, verifiedAt: users.emailVerifiedAt })
        .from(users)
        .where(and(eq(users.email, email), isNull(users.deletedAt)));

      // Письмо уходит только неподтверждённой живой заявке. Во всех остальных случаях — тот же
      // ответ и никакого письма: подтверждённому адресу второе подтверждение не нужно, а частые
      // запросы по одной учётке отсекает пятиминутный интервал.
      if (user && !user.verifiedAt && !(await throttledByAccount(user.id, 'verify_email'))) {
        await db.transaction(async (tx) => {
          const { token, expiresAt } = await issueEmailToken(
            {
              userId: user.id,
              purpose: 'verify_email',
              ttlSeconds: config.mail.verifyTtl,
              requestedIp: req.ip,
            },
            { tx },
          );
          await queueMail(
            {
              kind: 'verify_email',
              dedupeKey: `verify:${user.id}:${expiresAt.getTime()}`,
              to: email,
              subject: VERIFY_SUBJECT,
              content: verifyEmailContent(token),
              userId: user.id,
              entityType: 'user',
              entityId: user.id,
            },
            { tx },
          );
        });
      }

      reply.code(202);
      return { ok: true, message: NEUTRAL_MAIL_RESPONSE };
    },
  );

  /**
   * «Забыли пароль?» — запрос ссылки. Пароль не генерируется и письмом не отправляется: ссылка
   * подтверждает владение ящиком, а новый пароль человек задаёт сам на странице портала.
   */
  r.post(
    '/password-reset/request',
    { schema: { body: passwordResetRequestSchema }, config: mailRequestRateLimit },
    async (req, reply) => {
      const { email, captchaToken } = req.body;
      // И здесь капча первая, по той же причине: до неё портал названный адрес не ищет и письмо в
      // очередь не ставит.
      await verifyCaptcha(captchaToken, req.ip);
      assertMailEnabled();

      const [user] = await db
        .select({ id: users.id, isActive: users.isActive, verifiedAt: users.emailVerifiedAt })
        .from(users)
        .where(and(eq(users.email, email), isNull(users.deletedAt)));

      // Восстанавливать нечего у заявки, которой ещё не выдали доступ, и у неподтверждённого
      // адреса: там сценарий другой — подтверждение регистрации.
      const eligible = user && user.isActive && user.verifiedAt;
      if (eligible && !(await throttledByAccount(user.id, 'password_reset'))) {
        await db.transaction(async (tx) => {
          const { token, expiresAt } = await issueEmailToken(
            {
              userId: user.id,
              purpose: 'password_reset',
              ttlSeconds: config.mail.resetTtl,
              requestedIp: req.ip,
            },
            { tx },
          );
          await queueMail(
            {
              kind: 'password_reset',
              dedupeKey: `reset:${user.id}:${expiresAt.getTime()}`,
              to: email,
              subject: RESET_SUBJECT,
              content: passwordResetContent(token),
              userId: user.id,
              entityType: 'user',
              entityId: user.id,
            },
            { tx },
          );
        });
        // След в журнале о том, что ссылка действительно ушла. Без него администратор, разбирая
        // «мне ничего не приходило», видит только состоявшуюся смену пароля — и не может отличить
        // «письмо не запрашивали» от «запросили, но не дошло».
        //
        // Нейтральность ответа это не нарушает: запись появляется только там, где письмо
        // поставлено, а сам журнал внутренний и виден лишь администратору. Наружу по-прежнему
        // уходит один и тот же 202 любому адресу.
        await writeAudit({
          actorUserId: user.id,
          action: 'auth.password_reset_requested',
          entityType: 'user',
          entityId: user.id,
        });
      }

      // Один ответ на все случаи: иначе форма работала бы справочником «кто зарегистрирован».
      reply.code(202);
      return { ok: true, message: NEUTRAL_MAIL_RESPONSE };
    },
  );

  /** Новый пароль по ссылке из письма. */
  r.post(
    '/password-reset/confirm',
    { schema: { body: passwordResetConfirmSchema }, config: authRateLimit },
    async (req) => {
      const { token, newPassword } = req.body;
      const passwordHash = await hashPassword(newPassword);

      const changed = await db.transaction(async (tx) => {
        const row = await consumeEmailToken(token, 'password_reset', { tx });
        if (!row) return null;
        const [user] = await tx
          .select({ id: users.id, email: users.email, authVersion: users.authVersion })
          .from(users)
          .where(and(eq(users.id, row.userId), isNull(users.deletedAt), eq(users.isActive, true)));
        if (!user) return null;

        await tx
          .update(users)
          .set({
            passwordHash,
            // Смена пароля снимает и требование сменить его: человек это только что сделал.
            mustChangePassword: false,
            // Версия растёт — выданные access-токены перестают действовать сразу, не дожидаясь
            // истечения: если пароль меняют из-за угона, ждать четверть часа нечего.
            authVersion: user.authVersion + 1,
            updatedAt: new Date(),
          })
          .where(eq(users.id, user.id));
        // Остальные живые ссылки сброса гасятся: письмо, запрошенное дважды, не должно давать
        // вторую попытку смены после того, как пароль уже сменили.
        await revokeEmailTokens(user.id, 'password_reset', { tx });
        return user;
      });

      if (!changed) {
        throw err.badRequest(
          'Ссылка недействительна или устарела — запросите восстановление заново',
        );
      }

      // Sessions are revoked after the commit: they live in their own transaction, and a rollback of
      // the main one must not leave the account without them. The revoke covers both tables — the
      // refresh sessions and the portal (cookie) sessions.
      await revokeAllForUser(changed.id);
      await writeAudit({
        actorUserId: changed.id,
        action: 'auth.password_reset',
        entityType: 'user',
        entityId: changed.id,
      });
      // Уведомление о состоявшейся смене: если пароль восстановил не владелец, это единственный
      // сигнал, который до него дойдёт.
      await queueMail({
        kind: 'password_changed',
        dedupeKey: `password-changed:${changed.id}:${Date.now()}`,
        to: changed.email,
        subject: PASSWORD_CHANGED_SUBJECT,
        content: passwordChangedContent(),
        userId: changed.id,
        entityType: 'user',
        entityId: changed.id,
      });

      return { ok: true, message: 'Пароль изменён. Войдите с новым паролем.' };
    },
  );

  r.post('/login', { schema: { body: loginSchema }, config: authRateLimit }, async (req, reply) => {
    const { email, password } = req.body;
    // Only a live account is looked up: with the partial index (ADR 0063) a table may hold several
    // rows of one address — the live one and any number of archived ones — and without the filter
    // sign-in could pick an archived row and refuse a living person.
    const [row] = await userWithCounterpartyType().where(
      and(eq(users.email, email), isNull(users.deletedAt)),
    );
    const u = row
      ? {
          ...row.u,
          counterpartyType: row.counterpartyType,
          personDeletedAt: row.personDeletedAt,
          constructionObjectIds: row.constructionObjectIds,
          departmentIds: row.departmentIds,
          departmentObjectIds: row.departmentObjectIds,
          approvalDepartmentIds: row.approvalDepartmentIds,
          approvalDepartmentObjectIds: row.approvalDepartmentObjectIds,
          // The marks next to the role are derived from the grant codes, as in the principal: a set
          // assembled by an administrator does not get into this field (`systemAddonsOf`).
          addons: systemAddonsOf(row.grantCodes),
          // The codes themselves as they are, assembled sets included: the portal recognizes a
          // module profile by them, it does not compute rights from them.
          grantCodes: row.grantCodes,
          // The "database -> code" boundary is here as in the principal: `isPermission` stops an
          // orphan permission, so the subject gets an already filtered list.
          grantPermissions: row.grantPermissions.filter(isPermission),
        }
      : undefined;
    if (!u) throw err.invalidCredentials();
    const ok = await verifyPassword(u.passwordHash, password);
    if (!ok) throw err.invalidCredentials();
    if (!u.isActive) {
      throw err.inactive('Аккаунт не активирован — обратитесь к администратору');
    }
    // A dismissed driver does not sign in (ADR 0102, R2): the card was closed, the account was not
    // touched. The refusal stands here and not only in `loadPrincipal`: otherwise sign-in would
    // answer with success and a token after which every cabinet request gets 401, and the person
    // would read it as a broken portal.
    if (isPersonScopedRole(u.role) && (!u.personId || u.personDeletedAt)) {
      throw err.inactive(
        'Учётная запись водителя закрыта вместе с карточкой работника — обратитесь к администратору',
      );
    }

    const accessToken = await signAccessToken({ sub: u.id, role: u.role, av: u.authVersion });
    // The access token and the refresh cookie are for old tabs, which run the Bearer client until
    // the client floor of stage 1b; the session cookies are for the cookie client (ADR 0261). Both
    // sessions are issued in one transaction, and the portal one records the refresh family.
    // The session cookie the browser already holds is ended in the same transaction: it is about to be
    // overwritten, and its row would otherwise live on as an orphan.
    const { refresh, portal } = await issueSignInSessions(
      u.id,
      ctx(req),
      readPortalSessionCookie(req),
    );
    setRefreshCookie(reply, refresh.token, refresh.expiresAt);
    setPortalSessionCookies(reply, portal);
    await writeAudit({
      actorUserId: u.id,
      action: 'auth.login',
      entityType: 'user',
      entityId: u.id,
    });
    return {
      accessToken,
      expiresIn: config.auth.accessTtl,
      user: makeAuthUser(u, await enabledFeatures(db)),
    };
  });

  /**
   * The answer of `/auth/refresh`: an access token and the user. Built from a principal, which the
   * rotation path and the session mint both load, so the two answers cannot drift apart.
   */
  async function accessAnswer(principal: Principal) {
    const accessToken = await signAccessToken({
      sub: principal.id,
      role: principal.role,
      av: principal.authVersion,
    });
    return {
      accessToken,
      expiresIn: config.auth.accessTtl,
      user: makeAuthUser(principal, await enabledFeatures(db)),
    };
  }

  /**
   * Mints an access token from a live portal session cookie — the coexistence fallback of ADR 0261
   * (decision 6, rule 3), for an old tab whose refresh cookie is gone or whose token was replaced a
   * moment ago by another tab. No refresh cookie is issued and nothing is rotated.
   *
   * `null` means "no usable session", and the caller keeps its own refusal. A session counts only
   * when it is live and `method = password` (`portalSessionRefusal` refuses `sso`: the Bearer guard
   * never reads the session row, so a token minted from an su10 session would dodge its recheck, the
   * `idle` answer and its end — ADR 0261, decision 6). `familyId`, when given, demands the session
   * was born with that refresh family: a replaced token's family says which browser asks.
   *
   * It is a cookie-authenticated request like any other, so the `Sec-Fetch-Site` refusal applies;
   * the exact `Origin` check ran at the top of the route. CSRF does not: the old client sends no
   * such header, and the response is an access token that a foreign page cannot read.
   */
  async function mintFromPortalSession(
    req: FastifyRequest,
    reply: FastifyReply,
    familyId?: string,
  ) {
    const rawSession = readPortalSessionCookie(req);
    if (!rawSession) return null;
    assertSameSiteFetch(req);
    const row = await findPortalSessionByToken(rawSession);
    const now = new Date();
    if (!row || portalSessionRefusal(row, now)) return null;
    if (familyId !== undefined && row.refreshFamilyId !== familyId) return null;
    const principal = await loadPrincipal(row.userId);
    if (!principal) throw err.unauthorized('Сессия недействительна');
    await slidePortalSession(reply, row, rawSession, now);
    return accessAnswer(principal);
  }

  r.post('/refresh', { config: authRateLimit }, async (req, reply) => {
    assertCookieOrigin(req);
    const raw = readRefreshCookie(req);
    if (!raw) {
      // No refresh cookie at all: an old tab may still hold a live session cookie.
      const minted = await mintFromPortalSession(req, reply);
      if (minted) return minted;
      throw err.unauthorized('Отсутствует refresh-токен');
    }
    let rotated;
    try {
      rotated = await rotateRefreshSession(raw, ctx(req));
    } catch (e) {
      if (e instanceof RefreshInFlightError) {
        // Replaced a moment ago by another tab. The cookie is KEPT: its successor is on its way
        // from that tab, and dropping the cookie here would delete it. The answer is a 503 the old
        // client survives, unless this browser's session of the same family can mint the token.
        const minted = await mintFromPortalSession(req, reply, e.familyId);
        if (minted) return minted;
        throw e;
      }
      /*
       * Only the server's verdict on the token drops the cookie. A failure on the way to it (the
       * database did not answer, the rotation rolled back) leaves the token exactly as valid as it
       * was, and dropping the cookie then logged out everyone who reloaded a page during a failover.
       * A deadline during COMMIT is the one ambiguous case: if the rotation did land, the kept token
       * reads as reuse on the next refresh and ends the session, which is no worse than before.
       */
      if (e instanceof AppError) clearRefreshCookie(reply);
      // An unknown or expired token may fall back to a session cookie; a REUSED one never does: the
      // family was just revoked as stolen, and a session that survived it must not mint.
      if (e instanceof RefreshTokenRefused && e.reason !== 'reused') {
        const minted = await mintFromPortalSession(req, reply);
        if (minted) return minted;
      }
      throw e;
    }
    const principal = await loadPrincipal(rotated.userId);
    if (!principal) {
      clearRefreshCookie(reply);
      throw err.unauthorized('Сессия недействительна');
    }
    setRefreshCookie(reply, rotated.token, rotated.expiresAt);
    return accessAnswer(principal);
  });

  /**
   * The exchange (ADR 0261, decision 6, rule 2): a browser that holds a refresh cookie and no
   * usable session cookie trades it for a portal session. 204 on success and on the no-op below;
   * every refusal is a 401 with its own code. Guarded like `/auth/refresh` — the exact `Origin`
   * check and the `Sec-Fetch-Site` refusal; no CSRF token, because the session does not exist yet.
   * It is NOT exempt from the maintenance gate: the web bootstrap never reaches it during a window.
   *
   * What it does, in order:
   *  - no refresh cookie, or a token no row has, or an expired one: 401 `no_session` (the dead
   *    cookie is cleared; a missing one is not there to clear);
   *  - a session cookie that resolves to a LIVE row of the same user: nothing to do, a parallel tab
   *    has already done it — 204, no rotation, no new row. A dead or unknown session cookie counts
   *    as absent; a live row of ANOTHER user does not block the exchange, which replaces it;
   *  - an account that does not pass the checks of `/auth/refresh` (archived, deactivated, a closed
   *    driver card): 401, nothing rotated;
   *  - otherwise the token is rotated within its family, a portal session bound to the family is
   *    created in the same transaction, and the new refresh cookie and both session cookies are set.
   *    A token replaced less than 30 s ago answers 401 `refresh_in_flight` and keeps the cookie; a
   *    token replaced earlier is reuse — the family and its portal sessions are revoked.
   */
  r.post('/session', { config: authRateLimit }, async (req, reply) => {
    assertCookieOrigin(req);
    assertSameSiteFetch(req);
    const raw = readRefreshCookie(req);
    if (!raw) throw err.noSession('Отсутствует refresh-токен');
    const owner = await findRefreshTokenOwner(raw);
    if (!owner) {
      clearRefreshCookie(reply);
      throw err.noSession('Недействительный refresh-токен');
    }

    const rawSession = readPortalSessionCookie(req);
    if (rawSession) {
      const row = await findPortalSessionByToken(rawSession);
      if (row && row.userId === owner.userId && !portalSessionRefusal(row, new Date())) {
        return reply.code(204).send();
      }
    }

    // Before the rotation, so that a dead account costs no state change.
    const principal = await loadPrincipal(owner.userId);
    if (!principal) {
      clearRefreshCookie(reply);
      throw err.unauthorized('Сессия недействительна');
    }

    const outcome = await exchangeRefreshForPortalSession(raw, ctx(req), rawSession);
    switch (outcome.kind) {
      case 'exchanged':
        setRefreshCookie(reply, outcome.refresh.token, outcome.refresh.expiresAt);
        setPortalSessionCookies(reply, outcome.portal);
        return reply.code(204).send();
      case 'in_flight':
        // The cookie stays: the successor is on its way from the tab that rotated.
        throw err.refreshInFlight();
      case 'reused':
        clearRefreshCookie(reply);
        throw err.unauthorized('Повторное использование refresh-токена — сессии отозваны');
      case 'unknown':
      case 'expired':
        clearRefreshCookie(reply);
        throw err.noSession('Недействительный refresh-токен');
    }
  });

  /**
   * Logout passes on the `Origin` check alone: an old tab sends no CSRF header, and a forced logout
   * is the mildest thing a forged request could do. It ends the refresh family of the refresh
   * cookie, the portal sessions born with that family and the portal session of the session cookie,
   * and clears all three cookies whatever it found.
   */
  r.post('/logout', async (req, reply) => {
    assertCookieOrigin(req);
    await revokeSessionsOnLogout({
      refresh: readRefreshCookie(req),
      portal: readPortalSessionCookie(req),
    });
    clearRefreshCookie(reply);
    clearPortalSessionCookies(reply);
    return { ok: true };
  });

  /**
   * Besides the user, a cookie-authenticated `/me` answers two session questions (ADR 0261,
   * decisions 2 and 7): it stores the rights version it reports, which is what stops
   * `X-Auth-Changed`, and it sets both cookies again — a tab recovers a lost CSRF cookie this way.
   * It is a GET that writes, covered by the `Sec-Fetch-Site` refusal like the other writing GETs.
   */
  r.get('/me', { preHandler: [app.authenticate] }, async (req, reply) => {
    const principal = requirePrincipal(req);
    const session = req.portalSession;
    const rawToken = readPortalSessionCookie(req);
    if (session && rawToken) {
      // Only when it is news: a request that reports nothing new pays no round trip.
      if (principal.authVersion > session.reportedAuthVersion) {
        await markReportedAuthVersion(session.id, principal.authVersion);
      }
      // This response IS the report; the header would only send the tab here again.
      reply.removeHeader(AUTH_CHANGED_HEADER);
      setPortalSessionCookies(reply, {
        id: session.id,
        token: rawToken,
        idleExpiresAt: session.idleExpiresAt,
      });
    }
    return makeAuthUser(principal, await enabledFeatures(db));
  });

  r.post(
    '/change-password',
    {
      preHandler: [app.authenticate],
      schema: { body: changePasswordSchema },
      config: authRateLimit,
    },
    async (req, reply) => {
      const principal = requirePrincipal(req);
      const { currentPassword, newPassword } = req.body;
      const [row] = await userWithCounterpartyType().where(eq(users.id, principal.id));
      if (!row) throw err.unauthorized();
      const u = {
        ...row.u,
        counterpartyType: row.counterpartyType,
        constructionObjectIds: row.constructionObjectIds,
        departmentIds: row.departmentIds,
        departmentObjectIds: row.departmentObjectIds,
        approvalDepartmentIds: row.approvalDepartmentIds,
        approvalDepartmentObjectIds: row.approvalDepartmentObjectIds,
        addons: systemAddonsOf(row.grantCodes),
        grantCodes: row.grantCodes,
        grantPermissions: row.grantPermissions.filter(isPermission),
      };
      const ok = await verifyPassword(u.passwordHash, currentPassword);
      if (!ok)
        throw err.badRequest('Текущий пароль неверен', { currentPassword: 'Неверный пароль' });

      const passwordHash = await hashPassword(newPassword);
      const newAuthVersion = u.authVersion + 1;
      await db
        .update(users)
        .set({
          passwordHash,
          mustChangePassword: false,
          authVersion: newAuthVersion,
          updatedAt: new Date(),
        })
        .where(eq(users.id, u.id));
      // Both tables: the person's other tabs and devices end here, the current session included.
      await revokeAllForUser(u.id);

      // Fresh sessions keep the person signed in: the access token and the refresh cookie for tabs
      // that still run the Bearer client, a new portal session and its cookies for the cookie
      // client. The revoke above also ended the session this very request came with, and the new
      // cookies replace it in the browser.
      const accessToken = await signAccessToken({ sub: u.id, role: u.role, av: newAuthVersion });
      const { refresh, portal } = await issueSignInSessions(u.id, ctx(req));
      setRefreshCookie(reply, refresh.token, refresh.expiresAt);
      setPortalSessionCookies(reply, portal);
      await writeAudit({
        actorUserId: u.id,
        action: 'auth.password_change',
        entityType: 'user',
        entityId: u.id,
      });
      // The notice of the change is not a confirmation of the operation but a signal to the mailbox
      // owner: the password was changed by someone who knew the current one, and if that is not the
      // account's owner, this is the only way he can learn of it. With mail off the operation has
      // happened all the same: a password change does not depend on the letter.
      if (config.mail.enabled) {
        await queueMail({
          kind: 'password_changed',
          dedupeKey: `password-changed:${u.id}:${Date.now()}`,
          to: u.email,
          subject: PASSWORD_CHANGED_SUBJECT,
          content: passwordChangedContent(),
          userId: u.id,
          entityType: 'user',
          entityId: u.id,
        });
      }
      return {
        accessToken,
        expiresIn: config.auth.accessTtl,
        user: makeAuthUser({ ...u, mustChangePassword: false }, await enabledFeatures(db)),
      };
    },
  );
}
