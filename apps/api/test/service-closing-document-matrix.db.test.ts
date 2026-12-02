import { generateKeyPairSync, randomUUID } from 'node:crypto';
import pg from 'pg';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  hasServiceClosingDocument,
  isServiceClosingFile,
  SERVICE_FILE_KINDS,
  SERVICE_FILE_PURPOSES,
  type ServiceEstimateFormat,
  type ServiceFileKind,
  type ServiceFilePurpose,
  type ServiceRequestDto,
} from '@technic/contracts';
import { applyMigrations } from '../src/db/migration-journal';
// Types only: the values of these modules come through `await import` once the environment is set.
import type { db as AppDb } from '../src/db/client';
import type {
  serviceClosingFileMatchSql,
  serviceHasClosingDocumentSql,
} from '../src/services/service-estimate-revision';

/**
 * THE SQL/TS EQUIVALENCE MATRIX of the closing-document rule — the one test of the old estimate
 * format suite that survives ADR 0257 (section 2).
 *
 * WHY IT SURVIVES. The obligation to HAVE a closing document is gone (`serviceRequestNeedsClosingDocument`
 * is always false, the auto-close and the list queue stopped asking), but the RULE «which paper counts
 * as closing for which estimate format» is still written twice — `isServiceClosingFile` /
 * `hasServiceClosingDocument` in the contracts (the portal draws the document tab by it) and the SQL
 * helpers `serviceClosingFileMatchSql` / `serviceHasClosingDocumentSql`. Nothing in the server calls
 * the SQL pair since ADR 0257 — the auto-close and the list queue stopped asking — but it stays the
 * one SQL phrasing of the rule for whoever needs a document count in a query again. A TS predicate
 * cannot be called from a `WHERE`, so the copy is unavoidable, and only a matrix over every cell
 * keeps the two from drifting apart. The rest of the old file drove the estimate doors, which answer
 * 422 now (`service-request-gates.db.test.ts`).
 *
 * OWN DATABASE, as the file it was cut from: the cells are written as raw rows, and a base shared
 * with neighbours would meet them.
 *
 * Run:
 *
 *   TEST_DATABASE_URL=postgres://technic:technic@localhost:55990/technic_test \
 *     pnpm check:db service-closing-document-matrix
 */

const DB_URL = process.env.TEST_DATABASE_URL;
const OWN_DB_NAME = 'technic_sr_closing_matrix_test';
const OWN_DB = DB_URL?.replace(/\/[^/]+$/, `/${OWN_DB_NAME}`);
const ADMIN_DB = DB_URL?.replace(/\/[^/]+$/, '/postgres');

const RUN = randomUUID().slice(0, 8);

interface Ctx {
  db: typeof AppDb;
  closeDb: () => Promise<void>;
  adminId: string;
  serviceUserId: string;
  /** The subject of the matrix requests: raw rows need no equipment, a department will do. */
  departmentId: string;
  matchSql: typeof serviceClosingFileMatchSql;
  hasSql: typeof serviceHasClosingDocumentSql;
}

let ctx: Ctx;

function prepareEnv(databaseUrl: string): void {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  process.env.DATABASE_URL = databaseUrl;
  process.env.PUBLIC_ORIGIN ??= 'http://localhost:5173';
  process.env.COOKIE_SECRET ??= 'test-cookie-secret-0123456789abcdef';
  process.env.CSRF_SECRET ??= 'test-csrf-secret-0123456789abcdef';
  process.env.JWT_PRIVATE_KEY_PEM = String(privateKey.export({ type: 'pkcs8', format: 'pem' }));
  process.env.JWT_PUBLIC_KEY_PEM = String(publicKey.export({ type: 'spki', format: 'pem' }));
  process.env.S3_ENDPOINT ??= 'http://localhost:9000';
  process.env.S3_BUCKET ??= 'test';
  process.env.S3_ACCESS_KEY_ID ??= 'test';
  process.env.S3_SECRET_ACCESS_KEY ??= 'test-secret';
  process.env.LOG_LEVEL ??= 'error';
}

async function withAdmin(action: (client: pg.Client) => Promise<void>): Promise<void> {
  const client = new pg.Client({ connectionString: ADMIN_DB });
  await client.connect();
  try {
    await action(client);
  } finally {
    await client.end();
  }
}

/** An uploaded file as a raw row: the transport is not the subject, the link is. */
async function uploadedFile(userId: string, filename: string): Promise<string> {
  const res = await ctx.db.execute<{ id: string }>(sql`
    INSERT INTO files (bucket, object_key, filename, content_type, size, status, uploaded_by)
    VALUES ('test', ${`matrix/${RUN}/${randomUUID()}`}, ${filename}, 'application/pdf', 2048,
            'active', ${userId})
    RETURNING id`);
  return res.rows[0]!.id;
}

describe.skipIf(!DB_URL)('матрица эквивалентности закрывающего документа (SQL и TS)', () => {
  beforeAll(async () => {
    await withAdmin(async (client) => {
      await client.query(`DROP DATABASE IF EXISTS ${OWN_DB_NAME} WITH (FORCE)`);
      await client.query(`CREATE DATABASE ${OWN_DB_NAME}`);
    });
    const migrator = new pg.Client({ connectionString: OWN_DB });
    await migrator.connect();
    try {
      // A fresh database has no extensions yet; the migrations assume them.
      await migrator.query('CREATE EXTENSION IF NOT EXISTS pgcrypto');
      await migrator.query('CREATE EXTENSION IF NOT EXISTS citext');
      await migrator.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
      await applyMigrations(migrator);
    } finally {
      await migrator.end();
    }
    prepareEnv(OWN_DB!);
    const { db, closeDb } = await import('../src/db/client');
    const service = await import('../src/services/service-estimate-revision');

    async function makeUser(tag: string, role: string): Promise<string> {
      const res = await db.execute<{ id: string }>(sql`
        INSERT INTO users (email, last_name, first_name, middle_name, password_hash, role,
                           is_active, email_verified_at)
        VALUES (${`db-cm-${tag}-${RUN}@example.invalid`}, 'Тестовый', 'Пользователь', ${tag}, 'x',
                ${sql.raw(`'${role}'::role`)}, true, now())
        RETURNING id`);
      return res.rows[0]!.id;
    }
    const departmentRow = await db.execute<{ id: string }>(sql`
      INSERT INTO departments (code, name)
      VALUES (${`CM-${RUN}`}, ${`Отдел матрицы ${RUN}`})
      RETURNING id`);

    ctx = {
      db,
      closeDb,
      adminId: await makeUser('admin', 'admin'),
      serviceUserId: await makeUser('serv', 'shtab'),
      departmentId: departmentRow.rows[0]!.id,
      matchSql: service.serviceClosingFileMatchSql,
      hasSql: service.serviceHasClosingDocumentSql,
    };
  }, 300_000);

  afterAll(async () => {
    await ctx?.closeDb();
    if (!DB_URL) return;
    await withAdmin(async (client) => {
      await client.query(`DROP DATABASE IF EXISTS ${OWN_DB_NAME} WITH (FORCE)`);
    });
  });

  /**
   * МАТРИЦА ЭКВИВАЛЕНТНОСТИ (§6 плана) — единственное, что держит в согласии две реализации одного
   * правила: предикат контрактов (`isServiceClosingFile` / `hasServiceClosingDocument`) и SQL-условие
   * помощника, которым живут очередь и отбор пачки автозакрытия. Позвать TS-предикат из `WHERE`
   * нечем — оба отбора выбирают МНОЖЕСТВО заявок, у каждой свой формат, — значит копия неизбежна, и
   * разойтись может форма правила. Перечни видов при этом приходят из одних и тех же констант: ловит
   * матрица именно форму.
   *
   * КЛЕТКИ, КОТОРЫХ БАЗА НЕ ХРАНИТ, — тоже ответ, а не пробел: роль `estimate_basis` разрешена только
   * счёту и только со ссылкой на существующую ревизию (`service_request_files_basis_check` и
   * составной ключ). Такая клетка обязана быть «не закрывает» и у предиката — иначе правило
   * опиралось бы на состояние, которое существует лишь в одной из двух редакций.
   */
  it('матрица эквивалентности: TS-предикат и SQL-условие совпадают во всех клетках', async () => {
    const formats: (ServiceEstimateFormat | null)[] = [null, 'items', 'warranty', 'document'];
    const label = (
      format: ServiceEstimateFormat | null,
      kind: ServiceFileKind,
      purpose: ServiceFilePurpose,
    ): string => `формат ${format ?? 'нет'} × ${kind} × ${purpose}`;
    /** Расхождения двух редакций правила — единственное, чему в конце быть запрещено. */
    const mismatches: string[] = [];
    /** Клетки, которые база приняла: их состав сверяется отдельно — см. ниже про роль основания. */
    const stored: string[] = [];
    /** Ответ SQL-редакции по каждой принятой клетке: им же проверяется, что матрица не вырождена. */
    const sqlVerdict = new Map<string, boolean>();

    for (const format of formats) {
      // Заявка матрицы — прямым SQL: предмет здесь не цикл, а одна строка связи файла, и гонять
      // ради каждого формата весь цикл значило бы проверять ручки четыре раза заново.
      const request = await ctx.db.execute<{ id: string }>(sql`
        INSERT INTO service_requests (equipment_name, description, created_by,
                                      customer_department_id)
        VALUES (${`Матрица ${RUN}`}, ${`Матрица формата ${format ?? 'нет'}`}, ${ctx.adminId},
                ${ctx.departmentId})
        RETURNING id`);
      const requestId = request.rows[0]!.id;
      if (format) {
        await ctx.db.execute(sql`
          INSERT INTO service_request_estimate_revisions (request_id, revision, format, state,
                                                          submitted_by)
          VALUES (${requestId}, 1, ${format}, 'active', ${ctx.serviceUserId})`);
      }

      // Пустая заявка: закрывающего документа нет ни при одном формате, и у обеих редакций тоже.
      const empty = await ctx.db.execute<{ has: boolean }>(sql`
        SELECT ${ctx.hasSql(sql`r.id`)} AS has FROM service_requests r WHERE r.id = ${requestId}`);
      expect(empty.rows[0]!.has).toBe(
        hasServiceClosingDocument({ files: [] } as Pick<ServiceRequestDto, 'files'>, format),
      );

      for (const kind of SERVICE_FILE_KINDS) {
        for (const purpose of SERVICE_FILE_PURPOSES) {
          const cell = label(format, kind, purpose);
          const file = { kind, purpose };
          const ts = isServiceClosingFile(file, format);
          const tsExists = hasServiceClosingDocument(
            { files: [file] } as unknown as Pick<ServiceRequestDto, 'files'>,
            format,
          );
          const fileId = await uploadedFile(ctx.adminId, `${kind}.pdf`);
          try {
            await ctx.db.execute(sql`
              INSERT INTO service_request_files (request_id, file_id, kind, purpose,
                                                estimate_revision, attached_by)
              VALUES (${requestId}, ${fileId}, ${kind}, ${purpose},
                      ${purpose === 'estimate_basis' ? 1 : null}, ${ctx.adminId})`);
          } catch {
            // Клетки в базе нет — и предикат обязан отвечать «не закрывает»: иначе правило
            // опиралось бы на состояние, которого одна из двух редакций не знает.
            if (ts || tsExists) mismatches.push(`${cell}: нет в базе, а предикат закрывает`);
            continue;
          }
          const answer = await ctx.db.execute<{ match: boolean; has: boolean }>(sql`
            SELECT ${ctx.matchSql({ kind: sql`f.kind`, purpose: sql`f.purpose` }, sql`f.request_id`)}
                     AS match,
                   ${ctx.hasSql(sql`f.request_id`)} AS has
              FROM service_request_files f
             WHERE f.request_id = ${requestId} AND f.file_id = ${fileId}`);
          const row = answer.rows[0]!;
          if (row.match !== ts) {
            mismatches.push(`${cell}: TS ${ts}, SQL ${row.match} (условие на одну связь)`);
          }
          if (row.has !== tsExists) {
            mismatches.push(`${cell}: TS ${tsExists}, SQL ${row.has} (наличие документа)`);
          }
          stored.push(cell);
          sqlVerdict.set(cell, row.has);
          await ctx.db.execute(sql`
            DELETE FROM service_request_files
             WHERE request_id = ${requestId} AND file_id = ${fileId}`);
        }
      }
    }

    expect(mismatches).toEqual([]);

    /*
     * СОСТАВ ПРОЙДЕННЫХ КЛЕТОК СВЕРЯЕТСЯ ТОЧНО, а не «их было много». Клетка, которую база не
     * приняла, уходит из матрицы по ветке `catch` — и без этой сверки матрица прошла бы и в том
     * случае, когда САМАЯ ВАЖНАЯ клетка (счёт в роли основания — то, что и создаст Э4) не
     * материализовалась вовсе: предикат отвечает по ней «не закрывает», то есть отсутствие было бы
     * не отличить от согласия. Правило базы здесь повторено намеренно: роль основания разрешена
     * только счёту и только со ссылкой на существующую ревизию, поэтому у заявки без ревизий таких
     * клеток нет совсем.
     */
    const expectedStored = formats.flatMap((format) =>
      SERVICE_FILE_KINDS.flatMap((kind) =>
        SERVICE_FILE_PURPOSES.filter(
          (purpose) => purpose === 'closing_evidence' || (kind === 'invoice' && format !== null),
        ).map((purpose) => label(format, kind, purpose)),
      ),
    );
    expect(stored).toEqual(expectedStored);

    /*
     * МАТРИЦА НЕ ВЫРОЖДЕНА, и проверяется это ответами SQL-редакции, а не повторением TS-предиката:
     * сойдись обе на «никогда не закрывает», они совпали бы тоже — и матрица ни о чём бы не сказала.
     * Счёт закрывает построчную заявку и не закрывает документную, акт закрывает обе — в этих трёх
     * клетках и состоит вся волна.
     */
    expect(sqlVerdict.get(label('items', 'invoice', 'closing_evidence'))).toBe(true);
    expect(sqlVerdict.get(label('document', 'invoice', 'closing_evidence'))).toBe(false);
    expect(sqlVerdict.get(label('document', 'act', 'closing_evidence'))).toBe(true);
    expect(sqlVerdict.get(label(null, 'invoice', 'closing_evidence'))).toBe(true);
    // Счёт-основание не закрывает заявку ни при каком формате: роль — вторая половина правила.
    expect(sqlVerdict.get(label('items', 'invoice', 'estimate_basis'))).toBe(false);
  });
});
