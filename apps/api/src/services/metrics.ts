import { sql } from 'drizzle-orm';
import { moscowDateKeyOf } from '@technic/contracts';
import { CAPTCHA_CHECK_RESULTS, captchaMetrics } from '../auth/captcha';
import { config } from '../config';
import { db } from '../db/client';
import { assignmentBackstopCounters, assignmentBackstopRefusals } from './assignment-backstop';
import { countLegacyPeriodCalls } from './assignment-legacy-calls';
import { assignmentCommandCounters } from './assignment-command';
import { assignmentRetryCounters } from './assignment-retry';
import { readAssignmentModeState, readAssignmentPopulation } from './assignment-readiness';

/**
 * Метрики для мониторинга (§20, ADR 0075/0078).
 *
 * Почта — единственная часть портала, которая работает без человека: письмо составляется ночью,
 * отправляется фоном и о своей неудаче никому не рассказывает. Ошибку в интерфейсе кто-нибудь
 * заметит и позвонит; молчащую рассылку — нет, и узнают о ней тогда, когда водитель не приедет.
 * Поэтому наружу выведено ровно то, по чему настраиваются алерты: письма, которые уже не уйдут,
 * задачи, исчерпавшие попытки, и расписания, чьё время прошло, — последнее означает, что worker
 * не тикает вовсе.
 *
 * Формат — текстовый Prometheus. Значения считаются на каждый скрейп: запросы идут по индексам
 * (`mail_messages_status_idx`, `jobs_due_idx`), а частота скрейпа — раз в десятки секунд.
 *
 * ВТОРАЯ ЧАСТЬ — МОДУЛЬ ИСТОРИИ НАЗНАЧЕНИЯ (план `docs/assignment-periods-plan.md`, этап 4,
 * волна 4.2; нормы и разбор — [assignment-periods-observability.md](../../../../docs/assignment-periods-observability.md)).
 * Причина та же, что у почты, но с другой стороны: до переключения чтения модуль **молчит по
 * замыслу** — бэкстоп не отказывает, а пишет тень; готовность копится в колонках заявок; режим
 * меняется командой, которую никто не видит. Всё это состояния, о которых узнают последними,
 * а после cutover — от диспетчера. Наружу выведено то, по чему настраивается алерт и то, чем
 * меряется ход миграции:
 *
 * - **режим и время в нём** — заморозка, которую забыли снять, выглядит как «портал сломался»;
 * - **состояния готовности** — сколько заявок осталось довести до `ready` (предикат Р20);
 * - **метки загрязнения и устаревания** — незаконченная ревалидация;
 * - **тень бэкстопа и его боевые отказы** — до и после переключения соответственно;
 * - **исходы команд истории по видам**, и среди них конфликты сериализации: спайк §4.3 назвал их
 *   главным риском многопоточности;
 * - **повторы протокола В4 и их исчерпания** — первое растёт в норме и означает, что конкуренция
 *   разобрана без участия человека; второе обязано быть нулём и по нему же подбирается потолок
 *   повторов (`ASSIGNMENT_RETRY_ATTEMPTS`).
 *
 * Чего здесь **нет** намеренно. Поколения теневого сравнения (его цели считает оператор своей
 * командой в окне выката — держать ради этого два запроса в каждом скрейпе незачем) и «готов ли
 * cutover» одним числом: предикат многосоставный, ответ на него — перечень препятствий, и живёт
 * он в сводке `assignment:report`, а не в графике, на который смотрят раз в квартал.
 */

interface MetricSample {
  name: string;
  help: string;
  type: 'gauge' | 'counter';
  values: { labels?: Record<string, string>; value: number }[];
}

function render(samples: MetricSample[]): string {
  const lines: string[] = [];
  for (const metric of samples) {
    lines.push(`# HELP ${metric.name} ${metric.help}`);
    lines.push(`# TYPE ${metric.name} ${metric.type}`);
    for (const point of metric.values) {
      const labels = point.labels
        ? `{${Object.entries(point.labels)
            .map(([k, v]) => `${k}="${v}"`)
            .join(',')}}`
        : '';
      lines.push(`${metric.name}${labels} ${point.value}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

/**
 * `technic_up` says the process answers; `technic_metrics_database_ok` says whether this scrape
 * also carries the database series. Without the second, a failed collection and a series missing
 * from a healthy scrape looked the same from outside: both were just an absent series.
 */
function livenessSamples(databaseOk: boolean): MetricSample[] {
  return [
    {
      name: 'technic_up',
      help: '1 если сервис жив',
      type: 'gauge',
      values: [{ value: 1 }],
    },
    {
      name: 'technic_metrics_database_ok',
      help: '1 — ряды из базы в этом ответе собраны; 0 — сбор из базы упал, в ответе только ряды процесса',
      type: 'gauge',
      values: [{ value: databaseOk ? 1 : 0 }],
    },
  ];
}

/**
 * Series kept in the API process's memory, not in the database. They are rendered by both the full
 * collection and the fallback below, so a database outage cannot hide them: a captcha fail-open is
 * most likely exactly when the network or the database misbehaves, and that is when its alert must
 * still see the counter.
 */
function processSamples(): MetricSample[] {
  const captcha = captchaMetrics();
  return [
    {
      // In-memory because a captcha check is recorded nowhere else, and a table just for the
      // counter would mean a write on every registration. A restart zeroes the counter; `rate()`
      // and `increase()` recognise the reset, and the API runs as a single instance.
      //
      // All three outcomes are emitted from the start, zeroes included: otherwise the series would
      // appear only after the first event, and the `fail_open` alert would have nothing to compare
      // against until the first outage. The series was lost once in a merge (f72d02ed, 24.08.2026)
      // while the runbook alert kept relying on it; `metrics.db.test.ts` now asserts it.
      name: 'technic_captcha_checks_total',
      help: 'Проверки SmartCaptcha по исходу; fail_open — проверить не удалось, запрос пропущен',
      type: 'counter',
      values: CAPTCHA_CHECK_RESULTS.map((result) => ({
        labels: { result },
        value: captcha.checks[result],
      })),
    },
    {
      // Without this series "captcha switched off by an env edit" looks from outside like "captcha
      // on, but nobody registered": a disabled captcha has all counters at zero, and the truth is
      // only in `GET /auth/captcha`. Production starts only with the keys (config.ts), so a zero
      // there is either the owner's pause (`SMARTCAPTCHA_DISABLED`, logged at start) or an alarm.
      name: 'technic_captcha_enabled',
      help: '1 — ключи SmartCaptcha заданы и проверка работает; 0 — капча выключена (нет ключей или SMARTCAPTCHA_DISABLED=true)',
      type: 'gauge',
      values: [{ value: config.captcha.enabled ? 1 : 0 }],
    },
    {
      // Named exactly after what is checked: a garbage token is rejected. "The captcha protects"
      // does not follow — the same `failed` comes back for a wrong server key.
      name: 'technic_captcha_invalid_token_rejected',
      help: '1 — заведомо мусорный токен отвергнут; 0 — принят или проверить не удалось',
      type: 'gauge',
      values: [{ value: captcha.invalidTokenRejected }],
    },
    {
      // Without a timestamp, a 1 could linger forever from a long-past run. It moves after every
      // attempt, successful or not: its age tells whether the canary itself is alive, the outcome
      // is the gauge above. The two signals must not share one value.
      name: 'technic_captcha_canary_last_run_seconds',
      help: 'Unix-время последней завершённой попытки canary; 0 — не отработал ни разу',
      type: 'gauge',
      values: [{ value: captcha.canaryLastRunSeconds }],
    },
  ];
}

/**
 * The answer of `GET /metrics` when the database part of the collection failed: alive, marked
 * partial, and still carrying the process series.
 */
export function collectFallbackMetrics(): string {
  return render([...livenessSamples(false), ...processSamples()]);
}

/**
 * Расписание считается просроченным не в момент наступления времени, а спустя запас: планировщик
 * тикает раз в минуту, и мгновенная тревога срабатывала бы на каждом штатном запуске.
 */
const OVERDUE_MINUTES = 10;

export async function collectMetrics(): Promise<string> {
  const asOf = moscowDateKeyOf(new Date());
  const [
    mail,
    jobs,
    serviceMail,
    runs,
    overdue,
    assignmentMode,
    assignmentPopulation,
    legacyPeriodCalls,
  ] = await Promise.all([
    db.execute<{ status: string; count: string }>(
      sql`SELECT status::text AS status, count(*)::text AS count
            FROM mail_messages
           WHERE NOT is_test
           GROUP BY status`,
    ),
    db.execute<{ status: string; count: string }>(
      sql`SELECT status::text AS status, count(*)::text AS count
            FROM jobs
           GROUP BY status`,
    ),
    /**
     * Письма модуля «Орг.техника» за сутки, в разрезе вида и состояния (план расширения почты,
     * §5.12). Общий `technic_mail_messages` отвечает «сколько застряло», но не «каких»: рост
     * `failed` по подрядчикам в нём неотличим от роста по сводкам водителям, а разбирают их
     * по-разному. Сутки — окно алерта: письмо, застрявшее вчера, уже разобрано или уже неважно.
     *
     * ВТОРОЙ ПРЕФИКС — ПИСЬМА О СООБЩЕНИИ, ЧТО ТЕХНИКИ НЕТ В СПРАВОЧНИКЕ (план кандидатов, §10).
     * Отбор идёт по именам видов, а не по перечню из контрактов, и это осознанная плата: SQL здесь
     * читается глазами дежурного, и `LIKE` по префиксу переживает появление нового вида. Но плата
     * настоящая — вид, названный без префикса модуля, выпал бы из метрики МОЛЧА, и заметили бы это
     * тогда же, когда и всё в этом файле: на разборе «почему никто не получил письма». Оба
     * префикса поэтому названы здесь явно, а не собраны одним «всё, что похоже на модуль».
     */
    db.execute<{ kind: string; status: string; count: string }>(
      sql`SELECT kind::text AS kind, status::text AS status, count(*)::text AS count
            FROM mail_messages
           WHERE NOT is_test
             AND (kind::text LIKE 'service_request_%'
                  OR kind::text LIKE 'office_equipment_candidate_%')
             AND created_at > now() - interval '24 hours'
           GROUP BY kind, status`,
    ),
    db.execute<{ status: string; count: string }>(
      sql`SELECT status::text AS status, count(*)::text AS count
            FROM mailing_runs
           WHERE created_at > now() - interval '24 hours'
           GROUP BY status`,
    ),
    db.execute<{ count: string }>(
      sql`SELECT count(*)::text AS count
            FROM mailing_schedules
           WHERE is_enabled
             AND next_run_at IS NOT NULL
             AND next_run_at < now() - (${OVERDUE_MINUTES} || ' minutes')::interval`,
    ),
    /*
     * Управляющая строка — чтение по первичному ключу одной строки, дешевле в этом файле нет
     * ничего. Отсутствие строки означает остановленную запись (fail-closed автомата), и метрика
     * обязана показать это нулём режима, а не пропуском.
     */
    readAssignmentModeState(db),
    /*
     * Готовность — один проход по `vehicle_requests` с восемью `FILTER`. Индекса под него нет и он
     * не нужен: в заказах спецтехники счёт идёт на тысячи (репетиционная база — 5,5 тыс. заявок,
     * 3,4 тыс. в предикате), а один seq scan такой таблицы стоит единицы миллисекунд. Заведись
     * индекс — он всё равно не помог бы: считаются почти все строки, и планировщик выбрал бы скан.
     */
    readAssignmentPopulation(db, asOf),
    /*
     * Клиентский гейт cutover (И5): вызовы старого широкого маршрута с датами за неделю. Считается
     * по журналу, а не процессным счётчиком, — аттестация деплоя снимается через минуту после
     * перезапуска, и счётчик процесса доказывал бы свежесть процесса, а не отсутствие клиентов.
     */
    countLegacyPeriodCalls(db),
  ]);

  const byStatus = (rows: { status: string; count: string }[]) =>
    rows.map((r) => ({ labels: { status: r.status }, value: Number(r.count) }));

  /**
   * Распознавание талонов (ADR 0114, Р30/Р31). Причина та же, что у почты: контур работает без
   * человека, а его отказ выглядит как тишина — «талонов нет» неотличимо от «талоны в порядке».
   *
   * Все окна суточные и считаются по `created_at`: попытка принадлежит содержимому страницы и не
   * привязана к календарю заявки, поэтому «за вчера» здесь означает «вчера читали», а не «вчера
   * возили».
   */
  /**
   * МАССОВЫЕ ДЕЙСТВИЯ НАД ЗАЯВКАМИ (план `docs/office-equipment-bulk-actions-plan.md`, §8).
   *
   * ЭТО GAUGES ЗА ОКНО, А НЕ МОНОТОННЫЕ СЧЁТЧИКИ ПРОЦЕССА, и вид выбран не по привычке файла:
   * значения считаются запросом из БД, а журнал пачек убирается по сроку хранения — «counter»,
   * который умеет убывать, врал бы каждому `rate()`.
   *
   * Третья метрика — не про объём, а про здоровье протокола: незавершённая операция с истёкшей
   * арендой означает, что пачку никто не подхватил. Ноль здесь — норма, и любой другой ответ
   * разбирают руками; критерий приёмки К9 («в логе нет истёкших lease») проверяется именно ею.
   */
  const [bulkOperations, bulkRows, bulkExpired] = await Promise.all([
    db.execute<{ operation: string; state: string; count: string }>(
      sql`SELECT operation,
                 CASE WHEN finished_at IS NOT NULL THEN 'finished'
                      WHEN jsonb_array_length(row_results) >= requested_count
                        THEN 'finishing_notifications'
                      ELSE 'running' END AS state,
                 count(*)::text AS count
            FROM service_request_bulk_operations
           WHERE created_at > now() - interval '24 hours'
           GROUP BY operation, state`,
    ),
    /*
     * Исходы СТРОК, а не пачек: «доля failed объяснима» — вопрос про строки, и в разрезе пачек на
     * него ответа нет вовсе. Считается по checkpoint'ам, а не по итоговому отчёту: у незавершённой
     * пачки отчёта ещё нет, а её строки уже применены.
     */
    db.execute<{ operation: string; outcome: string; count: string }>(
      sql`SELECT o.operation, e.value->>'outcome' AS outcome, count(*)::text AS count
            FROM service_request_bulk_operations o
            CROSS JOIN LATERAL jsonb_array_elements(o.row_results) AS e
           WHERE o.created_at > now() - interval '24 hours'
           GROUP BY o.operation, e.value->>'outcome'`,
    ),
    db.execute<{ count: string }>(
      sql`SELECT count(*)::text AS count
            FROM service_request_bulk_operations
           WHERE finished_at IS NULL
             AND (lease_expires_at IS NULL OR lease_expires_at <= now())`,
    ),
  ]);

  const [attempts, tokens, blind, journal, review] = await Promise.all([
    db.execute<{ engine: string; status: string; scope: string; count: string }>(
      sql`SELECT engine, status, error_scope AS scope, count(*)::text AS count
            FROM waste_ticket_recognition_attempts
           WHERE created_at > now() - interval '24 hours'
           GROUP BY engine, status, error_scope`,
    ),
    db.execute<{ input: string; output: string }>(
      sql`SELECT coalesce(sum(input_tokens), 0)::text AS input,
                 coalesce(sum(output_tokens), 0)::text AS output
            FROM waste_ticket_recognition_attempts
           WHERE created_at > now() - interval '24 hours' AND engine = 'proxy'`,
    ),
    db.execute<{ status: string; count: string }>(
      sql`SELECT status, count(*)::text AS count FROM waste_ticket_blind_checks GROUP BY status`,
    ),
    /*
     * Размер журнала распознавания (Р30, миграция 0206). Срок хранения у него не задан намеренно:
     * метрика тем полезнее, чем длиннее ряд. Но «храним, пока не станет проблемой» требует, чтобы
     * проблему было видно — иначе о ней узнают из места, где кончилось.
     *
     * Оценка из статистики планировщика, а не `count(*)`: точное число здесь не нужно, а полный
     * проход по растущей таблице на каждом скрейпе — плата ни за что.
     */
    db.execute<{ rows: string }>(
      sql`SELECT GREATEST(reltuples, 0)::bigint::text AS rows
            FROM pg_class WHERE oid = 'waste_ticket_field_events'::regclass`,
    ),
    // Тот же предикат, что у реестра «требуют разбора» (Р24): график и список обязаны показывать
    // одно число, иначе один из них молча соврёт.
    db.execute<{ count: string }>(
      sql`SELECT count(*)::text AS count FROM waste_requests wr
           WHERE wr.deleted_at IS NULL AND (
             EXISTS (SELECT 1 FROM waste_tickets wt
                      WHERE wt.request_id = wr.id
                        AND (wt.status = 'unconfirmed' OR array_length(wt.needs_review_fields, 1) > 0))
             OR EXISTS (SELECT 1 FROM waste_ticket_files wf
                         WHERE wf.request_id = wr.id AND wf.status IN ('unsupported', 'failed'))
             OR EXISTS (SELECT 1 FROM waste_ticket_pages wp
                         WHERE wp.request_id = wr.id AND wp.status = 'failed')
             OR EXISTS (SELECT 1 FROM waste_ticket_blind_checks bc
                          JOIN waste_tickets wt2 ON wt2.id = bc.ticket_id
                         WHERE wt2.request_id = wr.id AND bc.status IN ('pending', 'mismatch'))
           )`,
    ),
  ]);

  return render([
    ...livenessSamples(true),
    {
      // Отладочные письма исключены: проверка вёрстки не должна выглядеть сбоем доставки.
      name: 'technic_mail_messages',
      help: 'Письма в журнале по состоянию (без отладочных)',
      type: 'gauge',
      values: byStatus([...mail.rows]),
    },
    {
      name: 'technic_jobs',
      help: 'Фоновые задачи по состоянию; dead — исчерпаны попытки',
      type: 'gauge',
      values: byStatus([...jobs.rows]),
    },
    {
      // Почтовая сводка пачки видна здесь же, отдельной метрики ей не заводится: у неё свой вид
      // письма (`service_request_bulk_summary`), и он попадает в этот разрез сам.
      name: 'technic_service_request_mail',
      help: 'Письма модуля «Орг.техника» за сутки по виду и состоянию (без отладочных)',
      type: 'gauge',
      values: [...serviceMail.rows].map((row) => ({
        value: Number(row.count),
        labels: { event: row.kind, status: row.status },
      })),
    },
    {
      name: 'technic_service_bulk_operations_24h',
      help: 'Массовые операции над заявками за сутки: вариант команды и состояние',
      type: 'gauge',
      values: [...bulkOperations.rows].map((row) => ({
        labels: { operation: row.operation, state: row.state },
        value: Number(row.count),
      })),
    },
    {
      name: 'technic_service_bulk_rows_24h',
      help: 'Строки массовых операций за сутки: вариант команды и исход строки',
      type: 'gauge',
      values: [...bulkRows.rows].map((row) => ({
        labels: { operation: row.operation, outcome: row.outcome ?? 'unknown' },
        value: Number(row.count),
      })),
    },
    {
      /*
       * Незавершённые пачки с истёкшей арендой. Ноль — норма: живую пачку heartbeat продлевает
       * перед каждой строкой, а брошенную подхватывает повтор по ключу либо уборка. Устойчиво
       * ненулевое значение означает, что ни того ни другого не случилось.
       */
      name: 'technic_service_bulk_expired_leases',
      help: 'Незавершённые массовые операции с истёкшей арендой владельца',
      type: 'gauge',
      values: [{ value: Number(bulkExpired.rows[0]?.count ?? 0) }],
    },
    {
      /*
       * Попытки за сутки в разрезе «чем читали × чем кончилось × чей сбой». Две оси ошибки здесь
       * не для красоты (Р29): `subsystem` означает «сервис не работает» и требует человека,
       * `item` — «эта бумага не читается» и означает лишь работу разбирающему. Алерт ставится на
       * первую; смешай их в одно число — и один упёршийся в лимит файл поднимал бы тревогу.
       */
      name: 'technic_ticket_attempts_24h',
      help: 'Попытки распознавания талонов за сутки: движок, исход, область сбоя',
      type: 'gauge',
      values: attempts.rows.map((r) => ({
        labels: { engine: r.engine, status: r.status, scope: r.scope || 'none' },
        value: Number(r.count),
      })),
    },
    {
      // Расход считается по попытке (Р30). Счёт оператора приходит в конце месяца, а вопрос
      // «сколько мы тратим» задают в середине.
      name: 'technic_ticket_tokens_24h',
      help: 'Токены боевых вызовов распознавания за сутки',
      type: 'gauge',
      values: [
        { labels: { direction: 'input' }, value: Number(tokens.rows[0]?.input ?? 0) },
        { labels: { direction: 'output' }, value: Number(tokens.rows[0]?.output ?? 0) },
      ],
    },
    {
      /*
       * Слепые перепроверки по состоянию (Р31). `pending` — ждут второго человека, `mismatch` —
       * ждут арбитра; растущий `mismatch` означает не плохую модель, а неразобранную очередь: без
       * арбитража расхождение остаётся сигналом «здесь смотреть», а не оценкой точности.
       */
      name: 'technic_ticket_blind_checks',
      help: 'Слепые перепроверки талонов по состоянию',
      type: 'gauge',
      values: byStatus([...blind.rows]),
    },
    {
      name: 'technic_ticket_field_events',
      help: 'Строк в журнале распознавания и разбора (оценка): по ней решают, когда нужна уборка',
      type: 'gauge',
      values: [{ value: Number(journal.rows[0]?.rows ?? 0) }],
    },
    {
      name: 'technic_ticket_review_pending',
      help: 'Заявки, чьи талоны ждут человека (реестр «Требуют разбора»)',
      type: 'gauge',
      values: [{ value: Number(review.rows[0]?.count ?? 0) }],
    },
    {
      name: 'technic_mailing_runs_24h',
      help: 'Запуски рассылок за сутки по состоянию',
      type: 'gauge',
      values: byStatus([...runs.rows]),
    },
    {
      /*
       * Теневая диагностика бэкстопа чужих дверей (план `assignment-periods-plan.md`, Р21/Р22,
       * фаза Ж5): сколько раз дверь, машиниста не спрашивающая, задела заказ, у которого история
       * назначения неполна. Пока `read_mode = legacy`, такие операции проходят — счётчик и есть
       * единственный способ узнать о них, не заглядывая в журнал.
       *
       * Значение процессное, а не `count(*)` по `audit_log`: журнал растёт от всего портала,
       * индекса по `action` у него нет, и скрейп раз в десятки секунд просматривал бы его целиком.
       * Ненулевое значение — повод открыть журнал: `action = 'assignment.backstop_shadow'`,
       * `entity_type = 'vehicle_request'`, и в `metadata` лежат те самые `requiredAnchors`.
       */
      name: 'technic_assignment_backstop_shadow',
      help: 'Срабатывания теневого бэкстопа истории назначения по дверям (с запуска процесса)',
      type: 'counter',
      values: assignmentBackstopCounters().map((c) => ({
        labels: { door: c.door },
        value: c.count,
      })),
    },
    {
      /*
       * Боевые отказы того же бэкстопа. Отдельная метрика, а не метка у прежней: счётчик тени в
       * режиме `history` замолкает по построению (отказ бросается до записи диагностики), и одна
       * метрика на оба состояния показывала бы падение до нуля ровно тогда, когда двери начали
       * отказывать. Разбор — риски §11 плана, пп. 12, 15, 16, 23.
       */
      name: 'technic_assignment_backstop_refusals',
      help: 'Отказы бэкстопа истории назначения по дверям после переключения чтения (с запуска процесса)',
      type: 'counter',
      values: assignmentBackstopRefusals().map((c) => ({
        labels: { door: c.door },
        value: c.count,
      })),
    },
    {
      /*
       * Исходы команд истории (каркас §8). Метка `outcome = serialization` — то самое исчерпание
       * повторов: спайк §4.3 показал, что общей строкой портала является в том числе счётчик
       * номеров бланков, и `W` считается по всему порталу, а не по заявке. `frozen` вне окна
       * выката означает забытую заморозку.
       */
      name: 'technic_assignment_command',
      help: 'Исходы команд истории назначения по дверям (с запуска процесса)',
      type: 'counter',
      values: assignmentCommandCounters().map((c) => ({
        labels: { door: c.door, outcome: c.outcome },
        value: c.count,
      })),
    },
    {
      /*
       * Протокол повторов на `40001` (план `assignment-periods-plan.md`, В4): сколько раз
       * транзакция команды пересчитывалась заново, потому что её снимок устарел под конкурентной
       * записью.
       *
       * Метрика РАСТУЩАЯ В НОРМЕ, и это про неё главное: повтор — штатный исход конкуренции, а не
       * происшествие. Смотреть на неё нужно в паре с исчерпаниями ниже: ненулевые повторы при
       * нулевых исчерпаниях означают, что протокол работает и людям об этом знать незачем.
       *
       * Метка `door="preview"` — предпросмотры всех дверей одной строкой: их повтор выбрасывает
       * только расчёт, тогда как повтор боевой команды выбрасывает работу под блокировкой заявки.
       */
      name: 'technic_assignment_retries',
      help: 'Повторы транзакций истории назначения на конфликте сериализации (с запуска процесса)',
      type: 'counter',
      values: assignmentRetryCounters().map((c) => ({
        labels: { door: c.door },
        value: c.retries,
      })),
    },
    {
      /*
       * Исчерпания потолка повторов: человек получил `503` с `Retry-After` вместо результата.
       *
       * Отдельная метрика, а не метка у прежней: у них разные нормы. Норма повторов — «растёт»,
       * норма исчерпаний — **ноль**, и одна метрика на оба состояния прятала бы второе в тени
       * первого. Ненулевое значение читается по закону спайка (§4.3): потолок `N` покрывает `W ≤ N`
       * одновременных писателей, поэтому исчерпания означают либо что боевое `W` выше настроенного
       * потолка (`ASSIGNMENT_RETRY_ATTEMPTS`), либо что общая строка портала — счётчик номеров
       * бланков ЭСМ-2 — перегружена массовым прогоном, который спайк велел делать однопоточным.
       *
       * Те же случаи считает и `technic_assignment_command{outcome="serialization"}`: там они
       * видны рядом с прочими исходами двери, здесь — рядом с числом повторов, по которому и
       * подбирается потолок.
       */
      name: 'technic_assignment_retry_exhausted',
      help: 'Исчерпания потолка повторов истории назначения: ответ 503 с Retry-After (с запуска процесса)',
      type: 'counter',
      values: assignmentRetryCounters().map((c) => ({
        labels: { door: c.door },
        value: c.exhaustions,
      })),
    },
    {
      /*
       * Режим модуля значением метки, а не числом: значений у него три и два, и график «сколько
       * сейчас 2» не читается никем. Единица на живой комбинации, ноль на остальных — обычный для
       * Prometheus приём info-метрики, по нему пишется и алерт («не `normal` дольше часа»), и
       * подпись на графике.
       */
      name: 'technic_assignment_mode',
      help: 'Режим модуля истории назначения: 1 у действующей пары «запись/чтение»',
      type: 'gauge',
      values: assignmentMode
        ? [{ labels: { write: assignmentMode.writeMode, read: assignmentMode.readMode }, value: 1 }]
        : // Строки нет — запись остановлена fail-closed, и молчать об этом нельзя.
          [{ labels: { write: 'missing', read: 'missing' }, value: 0 }],
    },
    {
      /*
       * Сколько секунд запись не в обычном режиме. Ноль при `normal`.
       *
       * Это главный алерт модуля до cutover: заморозка — операция на десятки минут, и забытая
       * означает портал, который «не сохраняет заявки» без единой ошибки в логах. Считается от
       * `updated_at` управляющей строки: её двигает только дверь режима.
       */
      name: 'technic_assignment_write_frozen_seconds',
      help: 'Сколько секунд запись модуля истории назначения не в обычном режиме (0 — норма)',
      type: 'gauge',
      values: [
        {
          value:
            assignmentMode && assignmentMode.writeMode !== 'normal'
              ? Math.max(0, Math.round((Date.now() - assignmentMode.updatedAt.getTime()) / 1000))
              : 0,
        },
      ],
    },
    {
      /*
       * Клиентский гейт cutover (И5): сколько раз за последнюю неделю срок работ правили **старым**
       * широким маршрутом вместо двери `/period`. Ноль — условие переключения чтения: после него
       * такой запрос получает `409 CLIENT_UPGRADE_REQUIRED`, и ненулевое значение означает живого
       * клиента, который разреза не знает.
       *
       * Gauge со скользящим окном, а не counter: вопрос здесь не «сколько было всего», а «есть ли
       * они сейчас», и ответ обязан со временем возвращаться к нулю сам.
       */
      name: 'technic_assignment_legacy_period_calls',
      help: 'Правок срока старым широким маршрутом за 7 дней (0 — клиентский гейт cutover пройден)',
      type: 'gauge',
      values: [{ value: legacyPeriodCalls }],
    },
    {
      /*
       * Ход миграции: заявки предиката Р20 + Р28 по состоянию истории. Сумма трёх значений и есть
       * популяция, требующая готовности; `ready` растёт прогоном бэкфилла и дверьми, `materialized`
       * убывает ремонтом. Метка `state` — те же три слова, что в колонке.
       */
      name: 'technic_assignment_history_requests',
      help: 'Заявки, требующие готовности истории (Р20 + Р28), по состоянию',
      type: 'gauge',
      values: [
        { labels: { state: 'empty' }, value: assignmentPopulation.empty },
        { labels: { state: 'materialized' }, value: assignmentPopulation.materialized },
        { labels: { state: 'ready' }, value: assignmentPopulation.ready },
      ],
    },
    {
      /*
       * Пометки поверх состояний, и они пересекаются с ним и друг с другом — поэтому отдельная
       * метрика, а не четвёртое значение `state`:
       *
       * - `dirty` — внутри дня история разошлась с бумагой (К4). Вне окна выката ненулевое
       *   значение — тревога: метка снимается тем же пересчётом, что и состояние;
       * - `stale` — состояние считалось не на сегодня. Вне окна выката это **норма** (границу
       *   изменяемого двигает календарь, пересчёт ленивый, З1), и алерта на нём нет; в окне выката
       *   это шкала ревалидации, которую доводят до нуля;
       * - `no_assignment` — заявка в работе без назначенной машины: истории не из чего строить, и
       *   прогон её не починит ни в первый раз, ни в десятый (Ю64 — 9,4 % репетиционной базы).
       */
      name: 'technic_assignment_history_flags',
      help: 'Пометки готовности истории: dirty — загрязнение, stale — пересчёт не на сегодня, no_assignment — нечего восстанавливать',
      type: 'gauge',
      values: [
        { labels: { flag: 'dirty' }, value: assignmentPopulation.dirty },
        { labels: { flag: 'stale' }, value: assignmentPopulation.stale },
        { labels: { flag: 'no_assignment' }, value: assignmentPopulation.emptyWithoutAssignment },
      ],
    },
    {
      // Растёт только если планировщик молчит: обычный запуск сдвигает время сразу.
      name: 'technic_mailing_schedules_overdue',
      help: `Включённые расписания, чьё время прошло более ${OVERDUE_MINUTES} минут назад`,
      type: 'gauge',
      values: [{ value: Number(overdue.rows[0]?.count ?? '0') }],
    },
    ...processSamples(),
  ]);
}
