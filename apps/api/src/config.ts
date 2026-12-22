import { readFileSync } from 'node:fs';
import { z } from 'zod';
import {
  DEFAULT_MAIL_ACCOUNT,
  MAIL_ACCOUNTS,
  emailSchema,
  mailAccountEnvPrefix,
  // The default of the neighbours window comes from contracts rather than being written here a
  // second time: the portal spells the same number in its filter label before any row arrives.
  SERVICE_REQUEST_REPEAT_WINDOW_DEFAULT_DAYS,
  type MailAccount,
} from '@technic/contracts';
import {
  clientFloorSatisfied,
  clientFloorStartupError,
  minClientContractSchema,
} from './lib/client-floor';
import { signInGroupComplete, ssoEnvIssues, ssoTuningShape } from './lib/sso-env';

/** Потолок длины причины: она едет в `prod.env` и в тело отказа, а не в отчёт. */
const MAINTENANCE_REASON_MAX_LENGTH = 200;

/**
 * Чистка публичного текста объявления о технических работах (план `docs/maintenance-mode-plan.md`,
 * §4.1).
 *
 * Значение едет в `prod.env`, и `CR`/`LF` в нём разорвали бы файл окружения: хвост строки прочитался
 * бы как отдельная переменная, и упала бы конфигурация всего сервиса, а не одно объявление. Поэтому
 * управляющие символы вычищаются здесь, хотя их же не пропускает команда при записи, — проверять
 * обязаны оба конца: файл правят и руками.
 *
 * Управляющий символ заменяется пробелом, а не выбрасывается: причину пишут связным текстом, и
 * склейка «работыдо утра» на месте перевода строки читалась бы хуже отсутствия причины вовсе.
 * Чистятся категории целиком, а не перечень символов: кроме `CR`/`LF` файл окружения ломают и
 * U+2028/2029, а невидимые управляющие (`Cf`) в публичном объявлении не нужны никому.
 *
 * Лишнее обрезается, а не отвергается: причина — украшение объявления, и валить старт `api` из-за
 * длины текста значило бы держать портал закрытым ради строки, которую в этот момент никто не
 * прочитает. Режется по кодовым точкам: `slice` разрубил бы суррогатную пару пополам, и в тело
 * отказа уехала бы половина символа.
 */
export function sanitizeMaintenanceReason(raw: string | undefined): string {
  if (!raw) return '';
  const cleaned = raw
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s{2,}/gu, ' ')
    .trim();
  return Array.from(cleaned).slice(0, MAINTENANCE_REASON_MAX_LENGTH).join('').trim();
}

const boolFromEnv = (def: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined ? def : v.toLowerCase() === 'true'));

/**
 * An empty string is a missing value for the variables that have a default: `NAME=` in an env file
 * is the usual way to «leave it at the default», and zod's `default` does not see it as missing.
 */
function emptyAsDefault<T extends z.ZodType>(schema: T) {
  return z.preprocess((value) => (value === '' ? undefined : value), schema);
}

const rawSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  API_PORT: z.coerce.number().int().default(3000),
  API_HOST: z.string().default('0.0.0.0'),
  PUBLIC_ORIGIN: z.string().url(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

  DATABASE_URL: z.string().min(1),
  DATABASE_MIGRATION_URL: z.string().optional(),
  PGSSLROOTCERT: z.string().optional(),
  DB_POOL_MAX: z.coerce.number().int().positive().default(10),
  // Pool limits (`db/bounded-pool.ts`): without them node-postgres waits forever, and a pool held by
  // half-open sockets hung login and readiness for twenty minutes on 26.10.2026. The worker reads
  // the same three names. The query deadline caps every query of the API, so a report that
  // legitimately runs longer needs this raised in prod.env, not a new release.
  DB_CONNECT_TIMEOUT_MS: z.coerce.number().int().positive().default(5_000),
  DB_IDLE_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  DB_QUERY_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),

  JWT_PRIVATE_KEY_PEM: z.string().optional(),
  JWT_PUBLIC_KEY_PEM: z.string().min(1),
  JWT_KID: z.string().default('technic-1'),
  JWT_ISSUER: z.string().default('technic-portal'),
  JWT_AUDIENCE: z.string().default('technic-portal-web'),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(900),
  REFRESH_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(1_209_600),
  COOKIE_SECRET: z.string().min(16),
  CSRF_SECRET: z.string().min(16),
  ARGON_MEMORY_KIB: z.coerce.number().int().positive().default(19_456),
  ARGON_TIME_COST: z.coerce.number().int().positive().default(2),
  ARGON_PARALLELISM: z.coerce.number().int().positive().default(1),

  S3_ENDPOINT: z.string().url(),
  S3_REGION: z.string().default('ru-central-1'),
  S3_BUCKET: z.string().min(1),
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
  S3_FORCE_PATH_STYLE: boolFromEnv(false),
  S3_UPLOAD_URL_TTL_SECONDS: z.coerce.number().int().positive().default(600),
  S3_DOWNLOAD_URL_TTL_SECONDS: z.coerce.number().int().positive().default(120),

  FILE_MAX_SIZE_BYTES: z.coerce.number().int().positive().default(52_428_800),
  FILE_MAX_PER_REQUEST: z.coerce.number().int().positive().default(20),

  // Печать путевого листа (ADR 0041): бланк переводит в PDF LibreOffice, поставленный в образ.
  // Путь настраиваемый — на рабочей машине разработчика он может лежать не в PATH.
  SOFFICE_BIN: z.string().default('soffice'),
  // Сроки печати в `env` не задаются намеренно (ADR 0148): они связаны с таймаутами nginx и
  // вкладки одной лестницей (`PRINT_BUDGET`), и переменная окружения, поднятая на одной машине,
  // разъехалась бы с остальными слоями молча — ровно так дефект и появился.
  //
  // Одновременных запусков конвертера, наоборот, ровно столько, сколько тянет конкретная машина:
  // это свойство железа, а не решения. Два — для VPS, который портал делит с соседями; на своём
  // сервере поднимают по числу свободных ядер.
  PRINT_CONCURRENCY: z.coerce.number().int().positive().default(2),

  // Почта (план `docs/mail-integration-plan.md`). Расписания, роли и состав рассылок сюда не
  // попадают: их меняет администратор во вкладке «Рассылки», и в `env` им делать нечего.
  MAIL_ENABLED: boolFromEnv(false),
  // `log` — разработка без внешней доставки: письмо составляется и остаётся в журнале.
  MAIL_TRANSPORT: z.enum(['log', 'smtp']).default('log'),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  // true только для implicit TLS (порт 465); для 587 и 2525 соединение поднимается STARTTLS.
  SMTP_SECURE: boolFromEnv(false),
  SMTP_USER: z.string().optional(),
  SMTP_PASSWORD: z.string().optional(),
  MAIL_FROM: z.string().optional(),
  MAIL_REPLY_TO: z.string().optional(),
  // Потолок отправки: у транзакционных провайдеров есть лимит, и рассылка на несколько сотен
  // адресов иначе упирается в него и получает отказы пачкой.
  MAIL_MAX_PER_MINUTE: z.coerce.number().int().positive().default(60),
  // IANA timezone времени рассылок и границ календарных периодов дайджеста.
  MAIL_SCHEDULER_TIMEZONE: z.string().default('Europe/Moscow'),
  MAIL_VERIFY_TTL_SECONDS: z.coerce.number().int().positive().default(86_400),
  MAIL_RESET_TTL_SECONDS: z.coerce.number().int().positive().default(3_600),
  MAIL_REGISTRATION_EXPIRY_DAYS: z.coerce.number().int().positive().default(7),
  // Общий секрет worker → API для `/internal/*`: ни у планировщика рассылок, ни у автозакрытия
  // заявок нет человека, от чьего имени они действуют, поэтому и не JWT.
  INTERNAL_API_TOKEN: z.string().optional(),

  // ── Приём писем от оргтехники (план `docs/office-equipment-mail-telemetry-plan.md`) ──
  //
  // Здесь ТОЛЬКО то, что читает сам API. Настройки ящика — адрес, учётные данные, транспорт,
  // период опроса, размер пачки — живут в воркере и читаются им самим
  // (`apps/worker/src/device-mail/config.ts`): это он ходит в ящик, а не портал.
  //
  // Разделение не вкусовое. Держи `DEVICE_MAIL_IMAP_PASSWORD` здесь — и пароль ящика окажется в
  // конфигурации процесса, которому он не нужен ни одной строкой; риск 9 формы исполнения говорит
  // прямо: «пароль читает только worker». Лишняя поверхность у секрета — это и есть дефект, даже
  // когда утечки ещё нет.
  //
  // Рубильника приёма тут тоже нет: он живёт строкой в базе (`device_mail_intake`) и меняется
  // `UPDATE`, а не перезапуском.
  DEVICE_MAIL_ACCOUNT: z.string().min(1).default('default'),
  // Потолок размера письма. Тело маршрута приёма считается от него С ПОПРАВКОЙ НА BASE64 — письмо
  // в четыре мегабайта даёт около 5,6 МБ тела, и лимит, равный потолку, отвергал бы законную почту
  // до того, как в базе появится хоть строка.
  DEVICE_MAIL_MAX_SIZE_BYTES: z.coerce.number().int().positive().default(5_242_880),
  DEVICE_MAIL_ALLOWED_SENDERS: z.string().default(''),
  // Срок хранения сырья. Тридцать дней — это ограничение на перечитывание, и оно принято вслух:
  // правка профиля перечитает только свежие письма.
  DEVICE_MAIL_RAW_TTL_DAYS: z.coerce.number().int().positive().default(30),

  // ── Replies by mail to the letters about an office-equipment request (ADR 0258) ──
  //
  // ONLY WHAT THE API ITSELF READS, the way the device mailbox above does it: the mailbox's address,
  // credentials, folder and polling period live in the worker (`apps/worker/src/service-reply-mail/
  // config.ts`), and the password stays out of this process. The three values here must agree with
  // the worker's by name and default: the account is the key of the cursor, and the size cap sets
  // the route's body limit.
  //
  // An EMPTY value takes the default, here as in the worker (`apps/worker/src/service-reply-mail/
  // config.ts`, `||` and `num`): `.env.example` says so, and `SERVICE_REPLY_MAIL_ACCOUNT=` left in
  // `prod.env` must not stop the API from booting. zod's `default` fires on a missing value only, so
  // the empty one is mapped to missing first (`emptyAsDefault`). Were the two sides to disagree,
  // an empty account would be an empty cursor key here against `replies` there.
  SERVICE_REPLY_MAIL_ACCOUNT: emptyAsDefault(z.string().min(1).default('replies')),
  // The cap of one letter. Above the device mailbox's five megabytes on purpose: a reply carries a
  // contractor's invoice or an act scanned at a few megabytes, and mail servers allow 20-25. The
  // route's body limit is computed from it WITH THE BASE64 OVERHEAD.
  SERVICE_REPLY_MAIL_MAX_SIZE_BYTES: emptyAsDefault(
    z.coerce.number().int().positive().default(20_971_520),
  ),
  // How long the raw letter stays in the storage. A person attaching an unmatched letter by hand
  // re-reads it, so thirty days is also the time that list can be worked through.
  SERVICE_REPLY_MAIL_RAW_TTL_DAYS: emptyAsDefault(z.coerce.number().int().positive().default(30)),

  // ── Опрос аппаратов по сети (решение `docs/adr/0205-device-network-poll.md`) ──
  //
  // Реестр целей строкой, а не таблицей: контур тестовый, аппарат один, и форма цели до ручных
  // проверок не устоялась. Разбор и смысл полей — `services/device-snmp/targets.ts`.
  //
  // COMMUNITY ЕДЕТ ЗДЕСЬ ЖЕ, ВНУТРИ СТРОКИ ЦЕЛИ. В SNMP v2c это пароль чтения, и его место —
  // среди секретов окружения. Наружу он не выходит ни одной ручкой.
  DEVICE_POLL_TARGETS: z.string().default(''),
  // Срок ожидания ответа. Три секунды — потолок УДЕРЖИВАЕМОГО запроса: человек нажал кнопку и
  // ждёт, а UDP не скажет «сеть недоступна» — молчание и есть ответ. Больше — и вкладка начнёт
  // выглядеть подвисшей на каждой выключенной машине.
  DEVICE_POLL_TIMEOUT_MS: z.coerce.number().int().positive().max(15_000).default(3_000),

  // Автозакрытие заявок оргтехники (план `docs/office-equipment-requests-rework-plan.md`, §7.3,
  // решение Н7): сколько созревших заявок портал закрывает за один прогон.
  //
  // Настройкой задан размер пачки, а не срок молчания: срок — правило цикла, одинаковое для всех
  // заявок (сутки, `SERVICE_AUTO_CLOSE_AFTER_HOURS`), а размер пачки — про нагрузку. В день выката
  // отбор увидит все заявки, стоявшие в «Решена» до него, и уменьшенное значение разбирает эту
  // очередь за несколько проходов вместо одного всплеска.
  SERVICE_REQUEST_AUTO_CLOSE_BATCH: z.coerce.number().int().positive().default(50),
  /**
   * Потолок обычных писем модуля на пару «заявка + адрес» в течение UTC-часа (план расширения
   * почты, §5.11). Сверх него уходит ОДНА сводка на окно: тишина хуже потока, но и письмо на
   * каждый шаг активной заявки приучает не читать почту. `0` снимает потолок совсем — на случай,
   * если счёт окажется тесен живой работе; править это должно быть можно без релиза.
   */
  SERVICE_MAIL_MAX_PER_REQUEST_HOUR: z.coerce.number().int().min(0).default(12),
  // Extra trusted service destinations must not change the SMTP identity or user notifications.
  SERVICE_MAIL_EXTRA_RECIPIENTS: z
    .string()
    .default('')
    .transform((raw) =>
      raw
        .split(',')
        .map((email) => email.trim())
        .filter(Boolean),
    )
    .pipe(z.array(emailSchema))
    .transform((emails) => [...new Set(emails.map((email) => email.toLowerCase()))]),
  /**
   * THE WINDOW OF THE "OTHER REQUESTS ON THE SAME UNIT" MARK, IN DAYS (ADR 0259, which changes
   * ADR 0170). A request is marked when another live, not cancelled request on the same unit was
   * filed within `[created_at − W; created_at + W]` of it.
   *
   * THE CODE DEFAULT IS THIRTY, so the mark is ON after a release without any step on the host:
   * the owner chose the number by survey, and ADR 0170 only waited for it. A circuit that does set
   * the variable keeps its own value.
   *
   * THE VARIABLE WAS RENAMED (it was `SERVICE_REQUEST_REPEAT_WINDOW_DAYS`) AND THE OLD NAME IS NOT
   * READ. The old `.env.example` declared `=0`, a `prod.env` may be a copy of it, and nobody can
   * look at prod from the repository: reading the old name would let a forgotten `=0` keep the mark
   * off silently after a release that promises "no manual step". A leftover old line is harmless.
   *
   * `0` IS THE SWITCH, NOT A "ZERO WINDOW": the server does not touch the database, no row carries
   * `repeat`, and the list filter answers an empty list. It is the emergency off — one setting and
   * no dead field in the interface.
   *
   * An environment setting rather than a table: the module has no settings screens (there are mail
   * switches), and making one for a single number would be out of proportion.
   */
  SERVICE_REQUEST_NEIGHBOUR_WINDOW_DAYS: z.coerce
    .number()
    .int()
    .min(0)
    .default(SERVICE_REQUEST_REPEAT_WINDOW_DEFAULT_DAYS),
  /**
   * МАССОВЫЕ ДЕЙСТВИЯ НАД ЗАЯВКАМИ (план `docs/office-equipment-bulk-actions-plan.md`, Р7).
   *
   * Четыре именованные настройки, а не эвристика по возрасту записи: «жива ли пачка» и «давно ли
   * начата» — разные вопросы, и отвечать на первый вторым значит однажды отобрать работающую пачку.
   *
   *   · аренда (`LEASE`) — сколько владелец держит пачку без heartbeat; продлевается ПЕРЕД каждой
   *     строкой, поэтому длительность самой пачки её не отбирает;
   *   · `LOCK_TIMEOUT` и `STATEMENT_TIMEOUT` — пределы транзакции ОДНОЙ строки, и оба обязаны быть
   *     меньше аренды: строка, застрявшая дольше, чем живёт аренда, дала бы двух владельцев сразу;
   *   · `ABANDON_HOURS` — с какого момента уборка закрывает брошенную пачку сохранённым итогом
   *     (готовые строки остаются `done`, необработанные получают `abandoned`);
   *   · `RETENTION_DAYS` — сколько живёт завершённый журнал. Предложение плана (В4) — 90 дней;
   *     срок настройкой, потому что «дольше для разбора спорных случаев» — вопрос заказчику, а не
   *     релизу.
   */
  SERVICE_REQUEST_BULK_LEASE_SECONDS: z.coerce.number().int().positive().default(60),
  SERVICE_REQUEST_BULK_LOCK_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(5),
  SERVICE_REQUEST_BULK_STATEMENT_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(30),
  SERVICE_REQUEST_BULK_ABANDON_HOURS: z.coerce.number().int().positive().default(24),
  SERVICE_REQUEST_BULK_RETENTION_DAYS: z.coerce.number().int().positive().default(90),
  // Распознавание талонов вывоза (ADR 0114, план `docs/waste-ticket-ocr-plan.md`).
  //
  // Наружу портал ходит **только** через LLM-прокси заказчика: ключей провайдера у него нет и не
  // будет, а `AI_PROVIDER_MODE` решает, живой это транспорт или заглушка. `stub` — не «выключено»,
  // а «отвечает предсказуемым ответом»: так работают тесты и разработка без сети и без расхода.
  AI_PROVIDER_MODE: z.enum(['proxy', 'stub']).default('stub'),
  PROXY_LLM_BASE_URL: z.string().url().optional(),
  PROXY_LLM_TOKEN: z.string().optional(),
  // Флаг выдан заказчиком вместе с адресом; его точный смысл подтверждается оператором прокси
  // (Р6 плана) — портал только передаёт его дальше и не толкует.
  PROXY_LLM_ACK_NO_PROVIDER_POLICY: boolFromEnv(false),

  // Признак модуля отдельно от транспорта: прокси может быть настроен, а распознавание выключено —
  // например, пока не получены ответы по хранению сканов (В1).
  TICKET_OCR_ENABLED: boolFromEnv(false),
  // Слаг каталога OpenRouter. Заглушка `proxy` означает «модель выбирает прокси» и остаётся
  // безопасным значением по умолчанию: при варианте B заказчик называет слаг сам, но до первого
  // замера мы не знаем какой (этап 1 плана).
  TICKET_OCR_MODEL: z.string().default('proxy'),
  TICKET_OCR_ESCALATION_MODEL: z.string().optional(),
  // Потолок обращений к прокси. Своей очереди у прокси две — наша клиентская и общая на всех, —
  // и упираться в чужую ценой отказов незачем.
  TICKET_OCR_MAX_PER_MINUTE: z.coerce.number().int().positive().default(30),
  // Длинная сторона после ресайза. Значение по умолчанию — потолок разрешения моделей 4.7+;
  // уточняется замером, потому что за пиксели платят токенами.
  TICKET_OCR_MAX_EDGE_PX: z.coerce.number().int().positive().default(2576),
  // Страниц в файле (В7): бухгалтерия сканирует пачкой на МФУ, и разбирать одну страницу из пяти
  // значило бы отправлять остальные на ручной ввод.
  TICKET_OCR_MAX_PAGES: z.coerce.number().int().positive().default(5),
  // Таймаут вызова зажат с двух сторон: он обязан быть меньше дедлайна прокси (~190 с) и меньше
  // `idle_in_transaction_session_timeout`, потому что вызов идёт внутри открытой транзакции.
  TICKET_OCR_HTTP_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  // Доля подтверждённых машинных талонов, уходящая на слепую перепроверку.
  TICKET_OCR_BLIND_CHECK_RATE: z.coerce.number().min(0).max(1).default(0.05),
  // Допуски сверки. Жёсткая — сумма талонов против факта закрытия: ноль означает «до кубометра»,
  // потому что за это платят. Мягкая — против заявленного: заявка это план, недогруз законен, и
  // замечание ставится только на перегруз. Дневной допуск нужен исторической дате, где фактической
  // даты вывоза нет вовсе и сверять приходится с плановой.
  TICKET_VOLUME_TOLERANCE: z.coerce.number().min(0).default(0),
  TICKET_VOLUME_PLAN_TOLERANCE: z.coerce.number().min(0).max(1).default(0.1),
  TICKET_DATE_TOLERANCE_DAYS: z.coerce.number().int().min(0).default(3),
  // Срок хранения **несвязанных** попыток распознавания: попытку, на которую ссылается живой
  // талон, уборка не трогает — это журнал цифры, а не мусор.
  TICKET_OCR_ATTEMPT_TTL_DAYS: z.coerce.number().int().positive().default(180),

  // Чтение чеков на автозапчасти (план `docs/auto-part-receipt-ocr-plan.md`). Транспорт общий с
  // талонами — прокси у портала один, — а признак модуля, модель и потолок свои: предметы разные
  // (рукописный бланк A6 против типографской таблицы A4), и выбор, сделанный замером для одного,
  // не должен молча применяться к другому. Умолчания обязаны совпадать с воркером до цифры
  // (`apps/worker/src/receipt-ocr/config.ts`): API решает, ставить ли задачу, воркер — как её
  // выполнять, а общий у них только prod.env.
  RECEIPT_OCR_ENABLED: boolFromEnv(false),
  RECEIPT_OCR_MODEL: z.string().default('proxy'),
  RECEIPT_OCR_MAX_PER_MINUTE: z.coerce.number().int().positive().default(30),
  RECEIPT_OCR_HTTP_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),

  /**
   * Client floor (ADR 0146 decision 7; `src/lib/client-contract.ts`). A request to `/api/v1/**`
   * with a contract BELOW the floor gets 426; a request without the header is read as contract 1.
   *
   * The default 1 is phase A: nobody is blocked. Phase B (floor = the new bundle's number) is a
   * SEPARATE action — `deploy-auto --client-floor=N` edits `prod.env` and recreates `api` — taken
   * after the new static is verifiably served; no rebuild is needed.
   *
   * The schema is shared with the deploy preflight (`src/lib/client-floor.ts`, ADR 0226): it must
   * read the value exactly as this line does, or it would predict a startup that does not happen.
   */
  MIN_CLIENT_CONTRACT: minClientContractSchema,

  /**
   * ПРОТОКОЛ ПОВТОРОВ КОМАНД ИСТОРИИ НАЗНАЧЕНИЯ (план `docs/assignment-periods-plan.md`, В4;
   * `src/services/assignment-retry.ts`).
   *
   * ПОЧЕМУ ЭТО НАСТРОЙКА, А НЕ КОНСТАНТА В КОДЕ. План изначально говорил «до трёх повторов», и
   * нагрузочный спайк ([отчёт](../../../docs/assignment-periods-spike.md), §4.3) это опроверг
   * измерением: при `W` одновременных писателях по одной строке `k`-й проходит ровно с `k`-й
   * попытки, поэтому потолок `N` покрывает `W ≤ N` и ни писателем больше. Три попытки хватают
   * только до трёх писателей; при четырёх 503 получают 25 %, при восьми — 62,5 %. Сколько `W` в
   * бою — неизвестно: общей строкой портала является счётчик номеров бланков ЭСМ-2, один на всю
   * базу, и конкуренция там межзаявочная. Число, которое придётся подбирать по метрике исчерпаний
   * на живом профиле, обязано правиться `prod.env`, а не релизом.
   *
   * ПЯТЬ, А НЕ ТРИ. Умолчание берёт запас к измеренному закону: обычный день портала — единицы
   * одновременных выписок, а бэкфилл и обратный прогон однопоточны по решению того же спайка (их
   * «сериализация снаружи» дешевле любого потолка). Цена запаса мала: выброшенная попытка стоит
   * 2,2–2,6 мс планирования, и порядок захвата «строка заявки первой» ловит отказ на **первом**
   * запросе транзакции.
   *
   * ПОТОЛОК У ПОТОЛКА. Десять — не оценка конкуренции, а защита от опечатки в `prod.env`: настройка
   * в сотню попыток держала бы соединение пула и человека на том, что уже проиграно, и выглядела
   * бы зависшим порталом. `1` — законное значение: им протокол выключается целиком.
   */
  ASSIGNMENT_RETRY_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(5),
  /**
   * Основание паузы между повторами, мс (полный джиттер, удвоение до восьмикратного). `0` —
   * повторять без пауз.
   *
   * Двадцать пять миллисекунд — величина того же порядка, что выброшенная работа (2,2–2,6 мс
   * планирования плюс ожидание блокировки). Пауза здесь не разгружает базу — очередь за строкой
   * PostgreSQL держит сам, — а расцепляет стадо: проигравших будит один и тот же коммит, и без
   * случайной задержки они возвращаются к строке тем же составом и в тот же миг.
   */
  ASSIGNMENT_RETRY_BACKOFF_MS: z.coerce.number().int().min(0).max(1_000).default(25),

  /**
   * Режим технических работ (план `docs/maintenance-mode-plan.md`; `src/lib/maintenance.ts`).
   *
   * Выключатель — переменная окружения и пересоздание контейнера, а не строка в базе (Р1): в окне
   * базу и мигрируют, а источник истины о закрытости портала не должен лежать в том, что
   * закрывают. Отсюда и умолчание: отсутствие переменной — это `off`, а не «не знаю».
   */
  MAINTENANCE_MODE: z.enum(['on', 'off']).default('off'),
  /** Публичный текст объявления; про чистку и обрезку — `sanitizeMaintenanceReason` выше. */
  MAINTENANCE_REASON: z.string().optional().transform(sanitizeMaintenanceReason),
  /**
   * Ожидаемое окончание работ, ISO 8601. Разбираемость проверяется на старте, потому что дальше
   * значение уходит в две машинные величины: `Retry-After` в секундах и `until` в теле отказа.
   * Неразбираемая строка не отличалась бы от отсутствия срока — портал молча звал бы вернуться
   * через две минуты весь длинный вечер миграции.
   *
   * Пустое значение читается как отсутствие срока: `MAINTENANCE_UNTIL=` — обычный способ снять
   * переменную в `prod.env`, и валить старт на снятии окна незачем.
   */
  MAINTENANCE_UNTIL: z
    .string()
    .optional()
    .refine((v) => v === undefined || v.trim() === '' || !Number.isNaN(Date.parse(v)), {
      message: 'ожидается дата ISO 8601, например 2026-09-04T03:00:00Z',
    }),
  /**
   * Эпоха токенов: access-токен с `iat <= AUTH_EPOCH_SINCE` недействителен (план §4.2, Р3).
   * Ставит её команда режима техработ, а спрашивает страж авторизации (`src/auth/plugin.ts`) —
   * и спрашивает ВСЕГДА, а не только в окне: обнуление доступа полезно само по себе.
   *
   * Умолчание `0` — «эпохи нет»: `iat` живого токена всегда больше нуля, и при умолчании страж не
   * отбивает никого. Переменная переживает снятие режима и никогда не убывает: сними её вместе с
   * `MAINTENANCE_MODE=off`, и токены, выданные до окна, снова стали бы валидными — обнуление
   * отменилось бы задним числом.
   */
  AUTH_EPOCH_SINCE: z.coerce.number().int().min(0).default(0),

  // ── su10 single sign-on (ADR 0266; plan `docs/sso-integration-plan.md`, section 6) ──
  //
  // Two groups, each all-or-nothing, and no mode switch (plan A2): su10 sign-in is on when every
  // `OIDC_*` is set, the group sync when `OIDC_ISSUER` and every `KC_*` is set. Turning either off is
  // unsetting its variables; password sign-in never depends on Keycloak. Stage 2 reads only the sync
  // group; the sign-in group is declared here so that one `prod.env` names every variable, and stage
  // 3 validates and uses it. A blank value counts as unset (`loadConfig` trims it).
  OIDC_ISSUER: z.string().optional(),
  OIDC_CLIENT_ID: z.string().optional(),
  OIDC_CLIENT_SECRET: z.string().optional(),
  OIDC_REDIRECT_URI: z.string().optional(),
  OIDC_POST_LOGOUT_REDIRECT_URI: z.string().optional(),
  // The tuning variables are parsed by the schema the deploy preflight runs too (`lib/sso-env.ts`).
  ...ssoTuningShape,
  /** 32 bytes, base64: encrypts the state cookies and the tokens stored on an su10 session (stage 3). */
  SSO_ENCRYPTION_KEY: z.string().optional(),
  /** Comma-separated origins whose referrer sends `/login` to su10 at once; default the issuer's origin. */
  SSO_ENTRY_ORIGINS: z.string().optional(),
  KC_ADMIN_API: z.string().optional(),
  KC_ADMIN_CLIENT_ID: z.string().optional(),
  KC_ADMIN_CLIENT_SECRET: z.string().optional(),
  KC_ACCESS_GROUP: z.string().optional(),
  /** Seconds between group syncs. Floor 10: the on-demand endpoint throttles at 15 s on its own. */
  KC_ACCESS_SYNC_INTERVAL_SEC: emptyAsDefault(z.coerce.number().int().min(10).default(300)),

  SENTRY_DSN: z.string().optional(),
  // Yandex SmartCaptcha (план `docs/smart-captcha-plan.md`, §8). Обе переменные серверные, включая
  // клиентский ключ: портал отдаёт его рантайм-ручкой `GET /auth/captcha`, а не вшивает в бандл, —
  // смена ключа не требует пересборки веба, а «включена ли капча» остаётся одним решением сервера.
  SMARTCAPTCHA_CLIENT_KEY: z.string().optional(),
  SMARTCAPTCHA_SERVER_KEY: z.string().optional(),
  // 3 секунды: проверка стоит перед регистрацией, которая и так ждёт argon2, а сорванный по
  // таймауту запрос всё равно проходит fail-open (§7) — ждать дольше не за чем.
  SMARTCAPTCHA_TIMEOUT_MS: z.coerce.number().int().positive().default(3_000),
  // An owner's pause (ADR 0130, item 16): the captcha is off while the keys stay in prod.env, so
  // turning it back on is deleting one line and recreating the container, not hunting for keys.
  // Only the exact `true` pauses: a typo leaves the captcha on, the safe side for a public form.
  SMARTCAPTCHA_DISABLED: boolFromEnv(false),
});

/**
 * Запас на расхождение часов при проверке эпохи токенов (план §4.1).
 *
 * Эпоху ставит команда временем сервера, и в норме она уже прошлое к моменту старта `api`. Запас
 * закрывает единственный законный случай, когда она чуть в будущем: между записью `prod.env` и
 * подъёмом контейнера часы подвинул NTP. Пять минут — заведомо больше такой поправки и заведомо
 * меньше любой настоящей ошибки: значение в миллисекундах или год, набранный с опечаткой, уезжают
 * в будущее на десятилетия.
 */
const AUTH_EPOCH_FUTURE_SKEW_SECONDS = 300;

/** Значения-заглушки, которые недопустимы в production. */
const PLACEHOLDER_RE = /CHANGE_ME/i;
const SECRET_KEYS = [
  'DATABASE_URL',
  'COOKIE_SECRET',
  'CSRF_SECRET',
  'S3_SECRET_ACCESS_KEY',
  'JWT_PRIVATE_KEY_PEM',
  'JWT_PUBLIC_KEY_PEM',
  'SMTP_PASSWORD',
  'INTERNAL_API_TOKEN',
  'SMARTCAPTCHA_SERVER_KEY',
  'PROXY_LLM_TOKEN',
  'OIDC_CLIENT_SECRET',
  'KC_ADMIN_CLIENT_SECRET',
  'SSO_ENCRYPTION_KEY',
] as const;

/** PEM может быть задан inline или путём к файлу. */
function resolvePem(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (value.includes('BEGIN')) return value.replace(/\\n/g, '\n');
  // иначе — путь к файлу
  return readFileSync(value, 'utf8');
}

const trimmed = (value: string | undefined): string => value?.trim() ?? '';

/**
 * The su10 variables (ADR 0266): the group sync of stage 2, and the sign-in group of stage 3.
 *
 * **Two groups, each all-or-nothing, judged by `lib/sso-env.ts`** — the same function the deploy
 * preflight (`scripts/sso-config-check.ts`) calls, so the preflight cannot pass an environment this
 * start then refuses. The sync group is `OIDC_ISSUER` + the four `KC_*`; the sign-in group is
 * `OIDC_ISSUER` + `OIDC_CLIENT_ID` + `OIDC_CLIENT_SECRET` + `OIDC_REDIRECT_URI` +
 * `OIDC_POST_LOGOUT_REDIRECT_URI` + `SSO_ENCRYPTION_KEY`. `OIDC_ISSUER` belongs to both, so the
 * «partial» test starts from each group's own names: none of a group's own variables set means that
 * group is off whatever else is, which keeps a portal with su10 sign-in and no sync — or the reverse
 * — from failing on the other group's variables. Any own variable set demands the whole group, and
 * the error names what is missing, like the SMTP group above: half a configuration would run a sync
 * that never reads (nobody would hear about it until the first person granted access did not
 * appear in the tab) or a sign-in button that always fails.
 */
function resolveSso(env: z.infer<typeof rawSchema>, isProd: boolean) {
  const issues = ssoEnvIssues(
    {
      OIDC_ISSUER: env.OIDC_ISSUER,
      OIDC_CLIENT_ID: env.OIDC_CLIENT_ID,
      OIDC_CLIENT_SECRET: env.OIDC_CLIENT_SECRET,
      OIDC_REDIRECT_URI: env.OIDC_REDIRECT_URI,
      OIDC_POST_LOGOUT_REDIRECT_URI: env.OIDC_POST_LOGOUT_REDIRECT_URI,
      SSO_ENCRYPTION_KEY: env.SSO_ENCRYPTION_KEY,
      KC_ADMIN_API: env.KC_ADMIN_API,
      KC_ADMIN_CLIENT_ID: env.KC_ADMIN_CLIENT_ID,
      KC_ADMIN_CLIENT_SECRET: env.KC_ADMIN_CLIENT_SECRET,
      KC_ACCESS_GROUP: env.KC_ACCESS_GROUP,
    },
    { publicOrigin: env.PUBLIC_ORIGIN, isProd },
    // A placeholder in production is refused by the generic secret check in `loadConfig`.
  ).filter((issue) => issue.problem !== 'placeholder');
  const raw = (name: string): string => trimmed(process.env[name]);
  const lines: string[] = [];
  for (const group of ['sync', 'sign-in'] as const) {
    const missing = issues
      .filter((i) => i.group === group && i.problem === 'missing')
      .map((i) => i.name);
    if (missing.length > 0) {
      lines.push(
        group === 'sync'
          ? `Сверка группы доступа su10 включается целиком или не включается вовсе: заполните ${missing.join(', ')}.`
          : `Вход через su10 включается целиком или не включается вовсе: заполните ${missing.join(', ')}.`,
      );
    }
  }
  for (const issue of issues) {
    if (issue.problem === 'not_url') {
      lines.push(
        `${issue.name} должен быть абсолютным адресом (https://…), получено «${raw(issue.name)}».`,
      );
    } else if (issue.problem === 'not_https') {
      lines.push(
        `${issue.name} в production должен начинаться с https://, получено «${raw(issue.name)}».`,
      );
    } else if (issue.problem === 'origin') {
      lines.push(`${issue.name} должен начинаться с PUBLIC_ORIGIN (${env.PUBLIC_ORIGIN}).`);
    } else if (issue.problem === 'key') {
      lines.push(`${issue.name} должен быть ровно 32 байтами в base64 (openssl rand -base64 32).`);
    }
  }
  if (lines.length > 0) throw new Error(lines.join('\n'));

  // One trailing slash is stripped: `iss` is compared as a string everywhere (tokens, the discovery
  // document, the `iss` response parameter, the link key `(issuer, sub)`), and an issuer written
  // `…/realms/su10/` in `prod.env` would otherwise never equal the `…/realms/su10` Keycloak signs.
  const issuer = trimmed(env.OIDC_ISSUER).replace(/\/$/, '');
  const adminApi = trimmed(env.KC_ADMIN_API);
  const adminClientId = trimmed(env.KC_ADMIN_CLIENT_ID);
  const adminClientSecret = trimmed(env.KC_ADMIN_CLIENT_SECRET);
  const group = trimmed(env.KC_ACCESS_GROUP);
  const syncEnabled = !!(adminApi || adminClientId || adminClientSecret || group);

  const entryOrigins = trimmed(env.SSO_ENTRY_ORIGINS)
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  const oidc = {
    issuer,
    clientId: trimmed(env.OIDC_CLIENT_ID),
    clientSecret: trimmed(env.OIDC_CLIENT_SECRET),
    redirectUri: trimmed(env.OIDC_REDIRECT_URI),
    postLogoutRedirectUri: trimmed(env.OIDC_POST_LOGOUT_REDIRECT_URI),
    scopes: env.OIDC_SCOPES,
    accessRole: env.OIDC_ACCESS_ROLE,
    recheckSec: env.OIDC_RECHECK_SEC,
    activityWindowSec: env.OIDC_ACTIVITY_WINDOW_SEC,
    maxOfflineSec: env.OIDC_MAX_OFFLINE_SEC,
    encryptionKey: trimmed(env.SSO_ENCRYPTION_KEY),
    /** Origins whose referrer sends `/login` to su10 at once (plan A13); default the issuer's own. */
    entryOrigins: entryOrigins.length > 0 ? entryOrigins : issuer ? [new URL(issuer).origin] : [],
  };
  // The group validated above is either fully set or not at all.
  const oidcConfigured = signInGroupComplete({
    OIDC_ISSUER: issuer,
    OIDC_CLIENT_ID: oidc.clientId,
    OIDC_CLIENT_SECRET: oidc.clientSecret,
    OIDC_REDIRECT_URI: oidc.redirectUri,
    OIDC_POST_LOGOUT_REDIRECT_URI: oidc.postLogoutRedirectUri,
    SSO_ENCRYPTION_KEY: oidc.encryptionKey,
  });

  return {
    /** Sign-in variables; `configured` — the whole group is set and validated. */
    oidc: { ...oidc, configured: oidcConfigured },
    /** The group sync of stage 2. `enabled` is false when no `KC_*` is set. */
    sync: {
      enabled: syncEnabled,
      issuer,
      adminApi,
      clientId: adminClientId,
      clientSecret: adminClientSecret,
      group,
      intervalSec: env.KC_ACCESS_SYNC_INTERVAL_SEC,
    },
  };
}

function loadConfig() {
  const parsed = rawSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Некорректная конфигурация окружения:\n${issues}`);
  }
  const env = parsed.data;
  const isProd = env.NODE_ENV === 'production';

  /*
   * Эпоха токенов из будущего валит старт, и валит его во всех окружениях (план §4.1, §4.2).
   *
   * Цена пропуска несимметрична: значение из будущего мертвит КАЖДЫЙ выданный токен до самого
   * этого времени — вкладка уходит в круг «401 → refresh → 401», портал выглядит сломанной
   * авторизацией, и причину ищут в страже и в ключах, а не в одной строке `prod.env`. Отказ на
   * старте называет её сам: `api` не поднимается, `deploy-auto` видит непрошедший health и не
   * объявляет выкат состоявшимся.
   */
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (env.AUTH_EPOCH_SINCE > nowSeconds + AUTH_EPOCH_FUTURE_SKEW_SECONDS) {
    throw new Error(
      `AUTH_EPOCH_SINCE=${env.AUTH_EPOCH_SINCE} — это будущее (на сервере сейчас ${nowSeconds}). ` +
        'Эпоха задаётся временем сервера в unix-СЕКУНДАХ (`date +%s`): значение из будущего ' +
        'обнуляет все токены, которые портал выдаст до него, и отказ выглядел бы поломкой входа. ' +
        'Частые причины — миллисекунды вместо секунд и разошедшиеся часы.',
    );
  }

  // Startup checks (§25): в production запрещены placeholder-значения.
  if (isProd) {
    for (const key of SECRET_KEYS) {
      const val = env[key];
      if (val && PLACEHOLDER_RE.test(val)) {
        throw new Error(`Секрет ${key} содержит placeholder-значение — задайте реальное.`);
      }
    }
    if (!env.PGSSLROOTCERT) {
      throw new Error('PGSSLROOTCERT обязателен в production (TLS verify-full к PostgreSQL).');
    }
    // Отсутствие ключей валит старт, а не выключает капчу: «портал в проде без капчи» — не
    // деградация, о которой можно узнать из метрики, а открытая форма регистрации, которую портал
    // выдал бы за исправную. Поэтому релиз без ключей в `prod.env` невозможен в принципе (§13).
    if (!env.SMARTCAPTCHA_CLIENT_KEY || !env.SMARTCAPTCHA_SERVER_KEY) {
      throw new Error(
        'SMARTCAPTCHA_CLIENT_KEY и SMARTCAPTCHA_SERVER_KEY обязательны в production: ' +
          'без них публичные формы остались бы без защиты.',
      );
    }
    // The release's client floor requirement (`REQUIRED_CLIENT_FLOOR`, ADR 0226). A startup
    // refusal, not a warning: an api that does not come up fails the health check, so `deploy-auto`
    // never declares such a rollout done. This is the last line of defence — `deploy-auto` asks the
    // same question before the migrations (`scripts/client-floor-check.ts`), so normally the
    // refusal never gets here. Production only: in dev and tests the floor is unset and defaults to
    // 1, there are no old tabs, and failing a local start would help nobody.
    if (!clientFloorSatisfied(env.MIN_CLIENT_CONTRACT)) {
      throw new Error(clientFloorStartupError(env.MIN_CLIENT_CONTRACT));
    }
  }

  // Почта включается целиком или не включается вовсе: половина настройки хуже выключенной: портал
  // принял бы регистрацию, которую невозможно подтвердить, и молча не отправил бы задание рейса.
  // Поэтому проверка на старте, а не отказ первого письма через сутки после выкатки.
  if (env.MAIL_ENABLED && env.MAIL_TRANSPORT === 'smtp') {
    const missing = (
      [
        ['SMTP_HOST', env.SMTP_HOST],
        ['SMTP_USER', env.SMTP_USER],
        ['SMTP_PASSWORD', env.SMTP_PASSWORD],
        ['MAIL_FROM', env.MAIL_FROM],
      ] as const
    )
      .filter(([, value]) => !value)
      .map(([key]) => key);
    if (missing.length > 0) {
      throw new Error(
        `MAIL_ENABLED=true с MAIL_TRANSPORT=smtp требует заполнить: ${missing.join(', ')}.`,
      );
    }
  }

  // Распознавание талонов с боевым транспортом требует адреса и токена прокси. Проверка стоит
  // здесь, а не при первом вызове: талон приезжает к закрытию заявки, и «не задан
  // PROXY_LLM_TOKEN» обнаружился бы вечером на закрытии, а не при выкате — ровно та же логика,
  // по которой почтовые каналы поднимаются на старте.
  if (env.TICKET_OCR_ENABLED && env.AI_PROVIDER_MODE === 'proxy') {
    const missing = (
      [
        ['PROXY_LLM_BASE_URL', env.PROXY_LLM_BASE_URL],
        ['PROXY_LLM_TOKEN', env.PROXY_LLM_TOKEN],
      ] as const
    )
      .filter(([, value]) => !value)
      .map(([key]) => key);
    if (missing.length > 0) {
      throw new Error(
        `TICKET_OCR_ENABLED=true с AI_PROVIDER_MODE=proxy требует заполнить: ${missing.join(', ')}.`,
      );
    }
  }

  // Ключи SmartCaptcha (§8). Проверки идут во всех окружениях, а не только в production: пара
  // ключей бывает неверна одинаково везде, а цена ошибки на стенде — три молча закрытые формы без
  // единого внятного слова в логе (сервис отвечает `failed`, и это выглядит как работающая капча).
  const captchaClientKey = env.SMARTCAPTCHA_CLIENT_KEY?.trim() ?? '';
  const captchaServerKey = env.SMARTCAPTCHA_SERVER_KEY?.trim() ?? '';

  // Один ключ без второго — заведомо нерабочее состояние в обе стороны: с одним клиентским виджет
  // показывается, но никем не проверяется; с одним серверным сервер требует токен, которого форме
  // неоткуда взять. Оба исхода хуже честно выключенной капчи.
  if (!!captchaClientKey !== !!captchaServerKey) {
    throw new Error(
      'SMARTCAPTCHA_CLIENT_KEY и SMARTCAPTCHA_SERVER_KEY задаются вместе или не задаются вовсе.',
    );
  }

  if (captchaClientKey && captchaServerKey) {
    // Префиксы ловят самую частую ошибку — ключи, переставленные местами при переносе в `prod.env`.
    if (!captchaClientKey.startsWith('ysc1_')) {
      throw new Error('SMARTCAPTCHA_CLIENT_KEY должен начинаться с `ysc1_` (клиентский ключ).');
    }
    if (!captchaServerKey.startsWith('ysc2_')) {
      throw new Error('SMARTCAPTCHA_SERVER_KEY должен начинаться с `ysc2_` (серверный ключ).');
    }
    // Длина — раньше сравнения хвостов. Без неё обрезанная пара (`ysc1_` и `ysc2_` без хвоста —
    // перенос строки в prod.env, обрезанный секрет в CI) проходит все проверки: `slice(5, 25)` у
    // обоих даёт пустую строку, и они «сходятся». Исход — ровно тот, против которого написана
    // сверка пары: включённая капча с негодным секретом и сплошной `failed`, снаружи неотличимый
    // от работающей защиты. Настоящие ключи длиннее сорока символов, 25 — префикс плюс общая часть.
    const MIN_KEY_LENGTH = 25;
    for (const [name, key] of [
      ['SMARTCAPTCHA_CLIENT_KEY', captchaClientKey],
      ['SMARTCAPTCHA_SERVER_KEY', captchaServerKey],
    ] as const) {
      if (key.length < MIN_KEY_LENGTH) {
        throw new Error(
          `${name} короче ${MIN_KEY_LENGTH} символов — ключ обрезан при переносе. ` +
            'Возьмите значение целиком из консоли Yandex Cloud.',
        );
      }
    }
    // У ключей одной капчи следующие 20 символов после префикса совпадают. Без этой сверки два
    // ключа от РАЗНЫХ капч пройдут проверку префиксов и молча закроют все формы портала: виджет
    // выдаст токен одной капчи, а проверять его будет секрет другой — сплошной `failed`, который
    // снаружи неотличим от работающей защиты.
    if (captchaClientKey.slice(5, 25) !== captchaServerKey.slice(5, 25)) {
      throw new Error(
        'SMARTCAPTCHA_CLIENT_KEY и SMARTCAPTCHA_SERVER_KEY принадлежат разным капчам: ' +
          'у пары одной капчи совпадают 20 символов после префикса.',
      );
    }
  }

  const sso = resolveSso(env, isProd);

  const sslCa = env.PGSSLROOTCERT ? readFileSync(env.PGSSLROOTCERT, 'utf8') : undefined;

  const maintenanceUntilRaw = env.MAINTENANCE_UNTIL?.trim() ?? '';
  const maintenanceUntil = maintenanceUntilRaw ? new Date(maintenanceUntilRaw).toISOString() : '';

  return {
    env: env.NODE_ENV,
    isProd,
    isDev: env.NODE_ENV === 'development',
    isTest: env.NODE_ENV === 'test',
    port: env.API_PORT,
    host: env.API_HOST,
    publicOrigin: env.PUBLIC_ORIGIN,
    logLevel: env.LOG_LEVEL,
    db: {
      url: env.DATABASE_URL,
      migrationUrl: env.DATABASE_MIGRATION_URL ?? env.DATABASE_URL,
      sslCa,
      poolMax: env.DB_POOL_MAX,
      connectTimeoutMs: env.DB_CONNECT_TIMEOUT_MS,
      idleTimeoutMs: env.DB_IDLE_TIMEOUT_MS,
      queryTimeoutMs: env.DB_QUERY_TIMEOUT_MS,
    },
    auth: {
      privateKeyPem: resolvePem(env.JWT_PRIVATE_KEY_PEM),
      publicKeyPem: resolvePem(env.JWT_PUBLIC_KEY_PEM)!,
      kid: env.JWT_KID,
      issuer: env.JWT_ISSUER,
      audience: env.JWT_AUDIENCE,
      accessTtl: env.ACCESS_TOKEN_TTL_SECONDS,
      refreshTtl: env.REFRESH_TOKEN_TTL_SECONDS,
      cookieSecret: env.COOKIE_SECRET,
      csrfSecret: env.CSRF_SECRET,
      argon: {
        memoryCost: env.ARGON_MEMORY_KIB,
        timeCost: env.ARGON_TIME_COST,
        parallelism: env.ARGON_PARALLELISM,
      },
      /**
       * Эпоха токенов: `iat <= epochSince` недействителен (`src/auth/plugin.ts`). Живёт в `auth`, а
       * не в `maintenance` рядом с остальными переменными окна: спрашивает её страж авторизации и
       * спрашивает всегда — связывать обнуление доступа с состоянием портала в коде незачем.
       */
      epochSince: env.AUTH_EPOCH_SINCE,
    },
    s3: {
      endpoint: env.S3_ENDPOINT,
      region: env.S3_REGION,
      bucket: env.S3_BUCKET,
      accessKeyId: env.S3_ACCESS_KEY_ID,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY,
      forcePathStyle: env.S3_FORCE_PATH_STYLE,
      uploadUrlTtl: env.S3_UPLOAD_URL_TTL_SECONDS,
      downloadUrlTtl: env.S3_DOWNLOAD_URL_TTL_SECONDS,
    },
    files: {
      maxSize: env.FILE_MAX_SIZE_BYTES,
      maxPerRequest: env.FILE_MAX_PER_REQUEST,
    },
    soffice: {
      bin: env.SOFFICE_BIN,
    },
    print: {
      concurrency: env.PRINT_CONCURRENCY,
    },
    mail: {
      enabled: env.MAIL_ENABLED,
      transport: env.MAIL_TRANSPORT,
      from: env.MAIL_FROM ?? '',
      replyTo: env.MAIL_REPLY_TO ?? '',
      maxPerMinute: env.MAIL_MAX_PER_MINUTE,
      timezone: env.MAIL_SCHEDULER_TIMEZONE,
      verifyTtl: env.MAIL_VERIFY_TTL_SECONDS,
      resetTtl: env.MAIL_RESET_TTL_SECONDS,
      registrationExpiryDays: env.MAIL_REGISTRATION_EXPIRY_DAYS,
      internalToken: env.INTERNAL_API_TOKEN ?? '',
      accounts: mailAccountsFromEnv(),
    },
    deviceMail: {
      /**
       * Ключ ящика в журнале. `min(1)` в схеме не случаен: у воркера умолчание ставится через
       * `||`, то есть срабатывает и на ПУСТОЙ строке, а `z.default()` — только на отсутствующей.
       * Разойдись они, и `DEVICE_MAIL_ACCOUNT=` в `prod.env` дал бы порталу пустой ключ против
       * `default` у воркера — ручка закрывала бы каждое письмо как «не тот ящик», отвечая воркеру
       * успехом и двигая курсор. То есть ящик вычерпывался бы в `ignored` молча.
       */
      account: env.DEVICE_MAIL_ACCOUNT,
      maxSizeBytes: env.DEVICE_MAIL_MAX_SIZE_BYTES,
      /** Пусто — верим всем, кто дописался в технический ящик (так выглядит пилот). */
      allowedSenders: env.DEVICE_MAIL_ALLOWED_SENDERS.split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
      rawTtlDays: env.DEVICE_MAIL_RAW_TTL_DAYS,
    },
    serviceReplyMail: {
      account: env.SERVICE_REPLY_MAIL_ACCOUNT,
      maxSizeBytes: env.SERVICE_REPLY_MAIL_MAX_SIZE_BYTES,
      rawTtlDays: env.SERVICE_REPLY_MAIL_RAW_TTL_DAYS,
    },
    devicePoll: {
      /** Сырая строка реестра: разбирает её `parsePollTargets`, и делает это в одном месте. */
      targets: env.DEVICE_POLL_TARGETS,
      timeoutMs: env.DEVICE_POLL_TIMEOUT_MS,
    },
    serviceRequests: {
      /** Размер пачки автозакрытия «Решена» → «Закрыта» за один прогон (Н7). */
      autoCloseBatch: env.SERVICE_REQUEST_AUTO_CLOSE_BATCH,
      mailMaxPerRequestHour: env.SERVICE_MAIL_MAX_PER_REQUEST_HOUR,
      mailExtraRecipients: env.SERVICE_MAIL_EXTRA_RECIPIENTS,
      /** Window of the neighbours mark, days; `0` switches the mark off wholly (ADR 0259). */
      repeatWindowDays: env.SERVICE_REQUEST_NEIGHBOUR_WINDOW_DAYS,
      /**
       * Протокол массовых действий (Р7). Потолок пачки сюда НЕ приезжает: он живёт в контрактах
       * (`SERVICE_REQUEST_BULK_LIMIT`), потому что его спрашивает и схема тела, и выбор строк в
       * портале — настройка окружения дала бы серверу и клиенту разные числа.
       */
      bulk: {
        leaseSeconds: env.SERVICE_REQUEST_BULK_LEASE_SECONDS,
        lockTimeoutSeconds: env.SERVICE_REQUEST_BULK_LOCK_TIMEOUT_SECONDS,
        statementTimeoutSeconds: env.SERVICE_REQUEST_BULK_STATEMENT_TIMEOUT_SECONDS,
        abandonHours: env.SERVICE_REQUEST_BULK_ABANDON_HOURS,
        retentionDays: env.SERVICE_REQUEST_BULK_RETENTION_DAYS,
      },
    },
    receiptOcr: {
      /** Ставить ли задачу чтения скана: модуль отдельно от транспорта. */
      enabled: env.RECEIPT_OCR_ENABLED,
      mode: env.AI_PROVIDER_MODE,
      model: env.RECEIPT_OCR_MODEL,
      maxPerMinute: env.RECEIPT_OCR_MAX_PER_MINUTE,
      httpTimeoutMs: env.RECEIPT_OCR_HTTP_TIMEOUT_MS,
    },
    ticketOcr: {
      enabled: env.TICKET_OCR_ENABLED,
      mode: env.AI_PROVIDER_MODE,
      proxy: {
        baseUrl: env.PROXY_LLM_BASE_URL ?? '',
        token: env.PROXY_LLM_TOKEN ?? '',
        ackNoProviderPolicy: env.PROXY_LLM_ACK_NO_PROVIDER_POLICY,
      },
      model: env.TICKET_OCR_MODEL,
      escalationModel: env.TICKET_OCR_ESCALATION_MODEL ?? '',
      maxPerMinute: env.TICKET_OCR_MAX_PER_MINUTE,
      maxEdgePx: env.TICKET_OCR_MAX_EDGE_PX,
      maxPages: env.TICKET_OCR_MAX_PAGES,
      httpTimeoutMs: env.TICKET_OCR_HTTP_TIMEOUT_MS,
      blindCheckRate: env.TICKET_OCR_BLIND_CHECK_RATE,
      tolerances: {
        volumeM3: env.TICKET_VOLUME_TOLERANCE,
        volumePlanShare: env.TICKET_VOLUME_PLAN_TOLERANCE,
        dateDays: env.TICKET_DATE_TOLERANCE_DAYS,
      },
      attemptTtlDays: env.TICKET_OCR_ATTEMPT_TTL_DAYS,
    },
    captcha: {
      // An empty string rather than `undefined`, by this file's convention (cf. `mail.from`).
      // `GET /auth/captcha` turns it into `clientKey: null`, the contract's only sign of "captcha
      // off" (§5). A pause blanks the key here and not in the route, so the form and the check keep
      // following one decision: the portal hides the field exactly when the server stops asking.
      clientKey: env.SMARTCAPTCHA_DISABLED ? '' : captchaClientKey,
      serverKey: captchaServerKey,
      timeoutMs: env.SMARTCAPTCHA_TIMEOUT_MS,
      // The server key decides, not a flag: a flag that could turn the check on without a key would
      // give a check with nothing to check by. The pause can only turn it off, so it is safe.
      enabled: !!captchaServerKey && !env.SMARTCAPTCHA_DISABLED,
      // Kept apart from `enabled`: "keys absent" and "owner paused it" read alike there, while the
      // release gate refuses the first and lets the second through (`scripts/check-captcha.ts`).
      paused: env.SMARTCAPTCHA_DISABLED,
    },
    clientGate: {
      /** Пол версии клиента; см. `MIN_CLIENT_CONTRACT` выше и `src/lib/client-contract.ts`. */
      minContract: env.MIN_CLIENT_CONTRACT,
    },
    assignment: {
      /**
       * Протокол повторов на `40001` (В4); читает его `src/services/assignment-retry.ts`. Разбор
       * обоих чисел — у переменных `ASSIGNMENT_RETRY_*` выше: потолок подбирается по метрике
       * исчерпаний, и держать его константой в коде значило бы подбирать его релизами.
       */
      retry: {
        attempts: env.ASSIGNMENT_RETRY_ATTEMPTS,
        backoffMs: env.ASSIGNMENT_RETRY_BACKOFF_MS,
      },
    },
    maintenance: {
      /** Состояние окна; см. `MAINTENANCE_MODE` выше и `src/lib/maintenance.ts`. */
      enabled: env.MAINTENANCE_MODE === 'on',
      /** Уже вычищенный и обрезанный текст: `''` — «причина не названа», по соглашению файла. */
      reason: env.MAINTENANCE_REASON,
      /**
       * Срок в каноническом ISO: разбирать его будут и `Retry-After`, и вкладка, а из `prod.env`
       * он приходит в любом написании, которое понял `Date.parse`. Приведение стоит здесь, где
       * неразбираемое значение уже отвергнуто, а не в двух местах разбора.
       */
      until: maintenanceUntil,
    },
    sso,
    sentryDsn: env.SENTRY_DSN,
  };
}

/**
 * Состояние почтовых каналов (план `docs/office-equipment-mail-and-history-plan.md`, Р83–Р89).
 *
 * Отправляет письма worker, и настройки каналов — его: `MAIL_ACCOUNT_<КЛЮЧ>_*` в общем `prod.env`.
 * API сюда лезет ровно за двумя вещами: настроен ли канал на этом сервере и от кого придёт письмо.
 * Первое нужно, чтобы отладочная отправка не предлагала канал, которого нет, — иначе письмо тихо
 * ляжет в очередь и будет ждать настройки; второе — чтобы в форме было видно отправителя.
 *
 * Читается напрямую из `process.env`, а не через схему конфигурации: эти переменные принадлежат
 * воркеру, и объявлять их обязательными для API значило бы требовать почтовые настройки от
 * процесса, который писем не отправляет. **Пароля здесь нет и быть не должно** — только признак и
 * адрес отправителя.
 */
function mailAccountsFromEnv(): Record<MailAccount, { configured: boolean; from: string }> {
  const read = (account: MailAccount): { configured: boolean; from: string } => {
    if (account === DEFAULT_MAIL_ACCOUNT) {
      const from = process.env.MAIL_FROM ?? '';
      return { configured: !!process.env.SMTP_HOST && !!from, from };
    }
    const prefix = mailAccountEnvPrefix(account);
    const from = (prefix ? process.env[`${prefix}_FROM`] : undefined) ?? '';
    const host = (prefix ? process.env[`${prefix}_HOST`] : undefined) ?? '';
    return { configured: !!host && !!from, from };
  };
  return Object.fromEntries(MAIL_ACCOUNTS.map((a) => [a, read(a)])) as Record<
    MailAccount,
    { configured: boolean; from: string }
  >;
}

export type AppConfig = ReturnType<typeof loadConfig>;

export const config: AppConfig = loadConfig();

/** Проверка наличия приватного ключа (только для api, не для worker). */
export function assertSigningKey(cfg: AppConfig): asserts cfg is AppConfig & {
  auth: { privateKeyPem: string };
} {
  if (!cfg.auth.privateKeyPem) {
    throw new Error('JWT_PRIVATE_KEY_PEM обязателен для api-сервиса (подпись access-токенов).');
  }
}
