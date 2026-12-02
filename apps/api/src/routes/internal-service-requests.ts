import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sweepServiceRequestBulk } from '../services/service-request-bulk';
import { sql } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../db/client';
import { writeAudit } from '../lib/audit';
import { err } from '../lib/errors';
import { logger } from '../logger';
import { queueRequesterMail } from '../services/service-request-requester-mail';

/**
 * Внутренние маршруты заявок оргтехники: ими worker будит автозакрытие «Решена» → «Закрыта»
 * (план `docs/office-equipment-requests-rework-plan.md`, §7.3; решение Н7 набросков).
 *
 * ПОЧЕМУ ПЕРИОДИЧЕСКИЙ ОТБОР, А НЕ ОТЛОЖЕННАЯ ЗАДАЧА (Н7). Задачу с `runAt = «Решена» + сутки`
 * пришлось бы перезаводить при подшивке документа (иначе она срабатывает вхолостую), досоздавать
 * миграцией заявкам, уже стоящим в «Решена» на день выката, а потерянная задача означала бы
 * заявку, которая не закроется никогда. Отбор по условию не знает ни одной из этих бед: он смотрит
 * на текущее состояние, а не на то, успел ли кто-то поставить задачу.
 *
 * ПОЧЕМУ ПРАВИЛО ЖИВЁТ В API, А НЕ В WORKER. Та же причина, что записана в `internal-mail.ts`:
 * worker подключён к базе голым `pg`, а правила закрытия, запись истории и письма живут здесь.
 * Второй экземпляр правил там означал бы, что заявки закрываются по двум расходящимся версиям
 * одного правила.
 *
 * Доступ — по общему секрету, а не по учётной записи: у автозакрытия нет человека, от чьего имени
 * оно действует. Наружу префикс `/internal` не проксируется (`deploy/nginx/spa.conf`), и это
 * второй рубеж: даже с утёкшим токеном постучаться можно только из внутренней сети.
 */

/**
 * Сколько заявка стоит в «Решена», прежде чем портал закроет её сам. Сутки — окно заказчика на
 * возражение (В8а набросков).
 *
 * Константой, а не настройкой: срок — это правило цикла, одинаковое для всех заявок портала, и
 * менять его через `env` значило бы менять смысл статуса «Решена» перезапуском сервиса. Настройкой
 * задан только размер пачки — он про нагрузку, а не про правило.
 */
export const SERVICE_AUTO_CLOSE_AFTER_HOURS = 24;

/**
 * Проверка общего секрета — та же, что у почтовых внутренних ручек. Скопирована, а не вынесена в
 * общий модуль: `internal-mail.ts` держит её приватной, а два вызова одного `if` не стоят третьего
 * файла. Разъехаться им негде — обе читают одно поле конфигурации.
 */
function assertInternalToken(req: FastifyRequest): void {
  const expected = config.mail.internalToken;
  // Пустой секрет не открывает дверь всем: он закрывает её совсем.
  if (!expected) throw err.unauthorized('Внутренний доступ не настроен');
  const got = req.headers['x-internal-token'];
  if (typeof got !== 'string' || got !== expected) {
    throw err.unauthorized('Недействительный внутренний токен');
  }
}

// ── Условие отбора ──
//
// Дальше идут куски одного предиката. Собраны они из констант, а не переписаны словами, потому что
// спрашивают их дважды: в отборе пачки и в перепроверке под блокировкой. Разъедься эти две
// редакции — заявка либо закрывалась бы вопреки условию, либо не закрывалась бы никогда.

// Строка заявки в запросах ниже называется `r`.

/**
 * The moment the request entered «Решена» — the anchor of the objection window (workflow-fixes plan
 * Н14). Not `completed_at`: that column holds the CHOSEN date of the work at midnight, and a request
 * closed with yesterday's date was mature the second it entered the status — the window never
 * opened. The date of the work may be moved afterwards (and later waves will do it on purpose), so
 * the window must not hang on it at all.
 *
 * THE WHOLE ANCHOR SINCE ADR 0257 (section 2). It used to be paired with the moment of the first
 * closing document for a contractor repair (`GREATEST(done_at, first document)`): the paper was the
 * proof of work and the window ran from it. Documents are no longer required, so the request waits
 * for nothing but the clock — the window opens at the entry into «Решена» for every request, and a
 * paper attached afterwards neither delays nor speeds the closing.
 *
 * `COALESCE` with `status_changed_at`, not a bare `done_at`, and forever: in the deploy window the
 * previous server moves a request into «Решена» without writing `done_at`, and a comparison with
 * `NULL` is false — such a request would hang in «Решена» silently. `status_changed_at` is written
 * by every transition of the old code too, and for a row in `done` it is the moment of that entry.
 *
 * KNOWN RESIDUAL, chosen deliberately (plan Н14): a request that was ALREADY in «Решена» at the
 * backfill keeps a non-empty `done_at`, and the previous server does not know the column. If that
 * server re-enters `done` inside the deploy window (rework and close again, hold and resume,
 * accepted → done), it writes `status_changed_at` but leaves the stale `done_at` — which wins here
 * and can make that one request mature at the next five-minute tick. The window is minutes long and
 * the case needs both the backfilled row and a move in it; the consequence is that this request may
 * close early. The alternative (reading `GREATEST` of the two) would turn the touch of a `done →
 * done` move into a restart of the objection window, which is the thing the anchor exists to stop.
 */
const DONE_AT = sql`COALESCE(r.done_at, r.status_changed_at)`;

/**
 * When the request matures: the anchor and the acceptance-window threshold `auto_close_not_before`,
 * whichever is LATER. The same twenty-four hours are counted from it.
 *
 * `auto_close_not_before` is a moment «from which the window starts anew», and it has two sources:
 *
 *  - the circle of the estimate retired by ADR 0257 — the resolution of a dispute about the
 *    exemption with the outcome «keep», and the signature that follows a dispute. Both doors answer
 *    422 now, but the values stay on old rows and keep working: the objection window after the
 *    unblocked request starts anew rather than firing on the first run;
 *  - the migration of ADR 0257 (`*_service_request_done_without_executor.sql`), which stamps the
 *    release day on every request that is already in «Решена». Those requests used to wait for a
 *    closing document that contractor repairs never had; with the demand gone their anchor is long
 *    past, and the first run after the deploy would have closed all of them in one batch with no day
 *    to object (the owner's decision of 02.12.2026). The release day lives in this column and not
 *    in a comparison with the journal of migrations here: the runtime user of the API is DML-only
 *    and may have no right to read `_migrations`, and a selection that failed on every run would
 *    stop the auto-close altogether. A request that enters «Решена» after the release has an anchor
 *    later than the stamp, so the stamp changes nothing for it.
 *
 * An empty value must pass through, and it does by itself: `GREATEST` in PostgreSQL skips `NULL`
 * among its arguments (it does not answer `NULL` as arithmetic does), so every ordinary request keeps
 * exactly the due moment it had. There is no `coalesce` branch here on purpose — it would suggest
 * that an empty threshold means some date, when it means «no threshold».
 *
 * The anchor is rewritten on EVERY entry into «Решена» (`DONE_AT`), so a return for rework and a
 * second closing count the day anew: the objection window opens after the last presentation of the
 * work, not after the first.
 */
const DUE_AT = sql`GREATEST(${DONE_AT}, r.auto_close_not_before)`;

/**
 * ОТКРЫТЫЙ СПОР ОБ ОСВОБОЖДЕНИИ ЗАПИРАЕТ АВТОЗАКРЫТИЕ — УСЛОВИЕМ ОТБОРА, А НЕ НАДЕЖДОЙ НА СТАТУС
 * (Р9 плана освобождения от согласования).
 *
 * Сегодня спор держит заявку в «Отложена», и по статусу она сюда не попадает — казалось бы, хватит.
 * Не хватает: статус — это механика остановки, а запрет стоит на самом споре. Из заморозки заявку
 * выводит не только разрешение: рядом живут одиночный и массовый возврат, административная правка
 * статуса и наследие, а запреты в ручках держатся проверками, которые можно обойти или потерять при
 * следующей переделке цикла. Любая такая дорога вернула бы заявку в «Решена» со спором на руках — и
 * портал закрыл бы её сам, то есть подтвердил бы решение, с которым «Ведение» как раз и не
 * согласилось. Проверка ровно там, где живёт запрет, стоит один индексный поиск: частичный
 * уникальный индекс `service_request_estimate_disputes_open_unique` покрывает этот `EXISTS` целиком.
 *
 * Условие осталось после ADR 0257 нарочно: спор открывался и разбирался ВНУТРИ того круга, который
 * выведен из работы, но строки открытых споров в базе остались, и «Ведение» разбирает их кнопкой
 * «Решена» (исход `keep`) либо отменой. Пока строка открыта, молчаливое закрытие её заявки было бы
 * тем же решением за людей.
 *
 * ГДЕ БЫЛИ ДВЕ ДРУГИХ ПОЛОВИНЫ ЗАМКА, ИХ БОЛЬШЕ НЕТ: «подпись под объёмом работ согласована» и «нет
 * ожидания подписи после спора» ушли вместе с объёмом работ (ADR 0257). Приёмка человеком сняла ту же
 * проверку (`acceptStep`), и автозакрытие обязано отвечать так же, иначе одну заявку человек принимал
 * бы, а портал оставлял висеть: заявка, решённая вручную с неподписанной ревизией, никогда бы не
 * закрылась.
 */
const NO_OPEN_DISPUTE = sql`NOT EXISTS (SELECT 1 FROM service_request_estimate_disputes d
                                         WHERE d.request_id = r.id AND d.state = 'open')`;

/**
 * Созревшая заявка целиком: решена, не удалена, дата работ проставлена, спора нет и срок вышел.
 *
 * Закрывающего документа здесь больше нет (ADR 0257): заявку не держит ни его отсутствие, ни
 * подпись под объёмом работ. Условие `completed_at IS NOT NULL` осталось — его пишет каждый вход в
 * «Решена» (закрытие работ, «Решена» вручную), и пустое значение означало бы строку-наследие, для
 * которой срок считать не от чего.
 *
 * Отложенная заявка (`on_hold`) сюда не попадает по статусу: её `status` не `done`, а
 * `held_from_status` условие не читает — отложенная заявка стоит, и срок ей не идёт. На спор,
 * однако, это правило не опирается: у него своё слагаемое (`NO_OPEN_DISPUTE`), потому что запрет
 * стоит на споре, а не на том статусе, в который спор заявку увёл.
 */
const MATURE = sql`r.status = 'done'
  AND r.deleted_at IS NULL
  AND r.completed_at IS NOT NULL
  AND ${NO_OPEN_DISPUTE}
  AND ${DUE_AT} <= now() - (interval '1 hour' * ${sql.param(SERVICE_AUTO_CLOSE_AFTER_HOURS)})`;

interface AutoCloseStats {
  /** Сколько строк удалось взять в пачку: столько же и максимум работы у этого прогона. */
  taken: number;
  closed: number;
  /** Перепроверка под блокировкой не сошлась — заявку успели тронуть между отбором и закрытием. */
  skipped: number;
  /** Закрытие одной заявки отбилось базой; остальные в пачке от этого не страдают. */
  failed: number;
}

/**
 * Один прогон автозакрытия.
 *
 * ПАЧКА БЕРЁТСЯ `FOR UPDATE SKIP LOCKED`. Пропуск занятых строк здесь не оптимизация, а условие
 * работоспособности (Н7): заявку в этот же момент может держать человек, закрывающий её руками, и
 * без `SKIP LOCKED` отбор встал бы за его транзакцией, потянув за собой весь пакет. Пропущенная
 * строка никуда не денется — следующий прогон возьмёт её через несколько минут.
 *
 * THE SIZE OF THE BATCH IS A SETTING, and it matters most a day after the release of ADR 0257: the
 * objection window of the requests that stood in «Решена» before it runs from the release day (the
 * migration stamps `auto_close_not_before`, see `DUE_AT`), and they all mature at one moment. A
 * smaller batch takes the queue in several passes instead of one.
 */
async function runAutoClose(limit: number): Promise<{ stats: AutoCloseStats; closed: string[] }> {
  const closed: string[] = [];
  let skipped = 0;
  let failed = 0;

  const taken = await db.transaction(async (tx) => {
    /**
     * Отложенные ограничения — немедленными на всю транзакцию пачки.
     *
     * Заявка держит инвариант исполнителя отложенным constraint-триггером (миграция M4): он
     * срабатывает на `COMMIT`, а не на `UPDATE`. В пачке это означало бы, что одна негодная строка
     * роняет `COMMIT` — и вместе с ним закрытие всех остальных заявок пачки, каждый прогон и
     * навсегда: отбор идёт от самых старых, и негодная строка попадала бы в пачку снова и снова.
     * `IMMEDIATE` переносит проверку на сам `UPDATE`, где её ловит точка сохранения ниже и отбивает
     * ровно одну заявку.
     */
    await tx.execute(sql`SET CONSTRAINTS ALL IMMEDIATE`);

    const batch = await tx.execute<{ id: string }>(sql`
      SELECT r.id, ${DUE_AT} AS due_at
        FROM service_requests r
       WHERE ${MATURE}
       ORDER BY due_at
       LIMIT ${sql.param(limit)}
       FOR UPDATE OF r SKIP LOCKED`);

    for (const row of batch.rows) {
      try {
        // Точка сохранения на заявку: отказ базы по одной строке не уносит пачку (см. выше).
        const done = await tx.transaction(async (one) => {
          /**
           * Перепроверка условий на момент вызова. Строка уже под блокировкой, но снимок
           * подзапросов у `FOR UPDATE` может быть старше её: между отбором и блокировкой заявку
           * успевают вернуть на доработку или отложить. Не сошлось хоть одно
           * условие — тихо пропускаем, следующий прогон посмотрит заново.
           */
          const fresh = await one.execute<{ estimate_revision: number }>(sql`
            SELECT r.estimate_revision FROM service_requests r
             WHERE r.id = ${row.id} AND ${MATURE}`);
          const current = fresh.rows[0];
          if (!current) return false;

          /**
           * Приёмка без человека: `accepted_at` есть, `accepted_by` пуст, источник — `auto`
           * (миграция M2 и её `CHECK`). «Автоматически, но кем-то» — состояние, которое никто не
           * объяснит, и база его не примет.
           *
           * `updated_by` тоже обнуляется: оставить там прежнего человека значило бы записать
           * закрытие на того, кто последним правил заявку, — а закрыл её портал.
           */
          // `done_at` is cleared on leaving «Решена», as `applyTransition` does on every exit.
          await one.execute(sql`
            UPDATE service_requests
               SET status = 'accepted',
                   done_at = NULL,
                   accepted_at = now(),
                   accepted_by = NULL,
                   acceptance_source = 'auto',
                   status_changed_at = now(),
                   updated_by = NULL,
                   updated_at = now(),
                   version = version + 1
             WHERE id = ${row.id}`);

          /**
           * Строка истории без автора: `changed_by` пуст, `actor_source = 'system'` (миграция M2).
           * Служебная учётка вместо пустоты была бы хуже пустоты — она появлялась бы в журнале
           * наравне с людьми, и «кто закрыл мою заявку» отвечалось бы именем, которого нет.
           */
          const history = await one.execute<{ id: string }>(sql`
            INSERT INTO service_request_status_history
                   (request_id, from_status, to_status, estimate_revision, changed_by, actor_source)
            VALUES (${row.id}, 'done', 'accepted', ${current.estimate_revision}, NULL, 'system')
            RETURNING id`);

          /**
           * The author hears that his request was closed (ADR 0227, D3 and E2), in this row's
           * savepoint: a SQL failure of the letter rolls back this one closure and leaves the
           * rest of the batch alone, exactly like a database refusal of the closure itself. The
           * actor is the portal (`null`), so the author is never "the actor" here, and the
           * service side stays silent on auto-close, as it was (the decision's «Out of scope»).
           */
          await queueRequesterMail(one, {
            event: 'service_request_requester_status',
            requestId: row.id,
            anchor: history.rows[0]!.id,
            actorId: null,
            serviceRecipients: [],
            extra: { fromStatus: 'done', toStatus: 'accepted', comment: '', automatic: true },
          });
          return true;
        });
        if (done) closed.push(row.id);
        else skipped += 1;
      } catch (e) {
        failed += 1;
        logger.error({ err: e, requestId: row.id }, 'Автозакрытие заявки оргтехники отбито базой');
      }
    }
    return batch.rows.length;
  });

  return { stats: { taken, closed: closed.length, skipped, failed }, closed };
}

export default async function internalServiceRequestRoutes(app: FastifyInstance): Promise<void> {
  /**
   * Закрыть созревшие заявки. Тела у запроса нет: размер пачки — настройка сервера
   * (`SERVICE_REQUEST_AUTO_CLOSE_BATCH`), и позволить worker'у называть своё число значило бы
   * завести второе место, где это решается.
   */
  app.post('/auto-close', async (req) => {
    assertInternalToken(req);
    const { stats, closed } = await runAutoClose(config.serviceRequests.autoCloseBatch);

    // Аудит — после `COMMIT` и по строке на заявку: «портал закрыл сам» обязано читаться в журнале
    // сущности рядом с человеческими действиями, а не выводиться из пустого автора.
    for (const id of closed) {
      await writeAudit({
        actorUserId: null,
        action: 'serviceRequest.autoAccept',
        entityType: 'serviceRequest',
        entityId: id,
        metadata: { afterHours: SERVICE_AUTO_CLOSE_AFTER_HOURS },
      });
    }
    if (stats.taken > 0) logger.info(stats, 'Автозакрытие заявок оргтехники');
    return stats;
  });

  /**
   * Уборка пакетных операций (план массовых действий, §6.3): брошенная пачка закрывается, а
   * завершённые старше срока хранения сносятся.
   *
   * Своей ручкой рядом с автозакрытием, а не задачей очереди: у обеих один хозяин (worker), одна
   * дверь (внутренний токен) и одно свойство — они смотрят на состояние, а не на задание, и
   * пропущенный проход ничего не теряет. Тела у запроса нет по той же причине: сроки — настройка
   * сервера, и позволить worker'у называть своё число значило бы завести второе место, где это
   * решается.
   *
   * Ответ отдаёт числа для лога worker'а: `abandoned` — сколько брошенных пачек закрыто (их строки
   * получили исход «брошена», а уже успевшим доставлена почтовая сводка), `purged` — сколько
   * завершённых снято по сроку.
   */
  app.post('/bulk-sweep', async (req) => {
    assertInternalToken(req);
    const { closed, purged } = await sweepServiceRequestBulk();
    if (closed > 0 || purged > 0) {
      logger.info({ abandoned: closed, purged }, 'Уборка пакетных операций заявок оргтехники');
    }
    return { abandoned: closed, purged };
  });
}
