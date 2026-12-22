/**
 * Срок хранения отклонённых заявок на регистрацию (ADR 0063 решение 7).
 *
 * Удаляется строка, у которой сошлись три признака: она в архиве дольше срока, у неё нет роли и
 * она не активна. Вместе это означает ровно одно — заявка на регистрацию, которой отказали (или
 * которую удалили нерассмотренной) и которая в портале ничего не делала. Учётка с ролью под
 * условие не подходит никогда: её судьбу решает человек, а не таймер.
 *
 * Отдельным модулем от цикла воркера, потому что это единственная его часть, которую нужно
 * проверять на живой схеме: условие отбора здесь — это и есть всё решение.
 */

export interface RetentionClient {
  query<R extends Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: R[] }>;
}

/** Псевдоним, а не `interface`: строку из БД принимает только тип с индексной сигнатурой. */
export type ExpiredRegistration = { id: string; email: string };

export interface RetentionResult {
  purged: ExpiredRegistration[];
  /** Строки, которые удержали внешние ключи: таких быть не должно, но молчать о них нельзя. */
  skipped: ExpiredRegistration[];
}

/**
 * The data-modifying CTEs that release the su10 identity of the accounts listed by `source` (a CTE
 * with a column `id`): delete their links, return the requests to `pending` with the decision
 * cleared (the request is created if the link had none), and write `sso.unlink` — the same effect as
 * `unlinkAccountTx` in the API with `block: false`. `via` is the reason recorded in the audit row.
 */
function releaseIdentityCtes(source: string, via: 'archive' | 'purge'): string {
  return `unlinked AS (
       DELETE FROM identity_links WHERE user_id IN (SELECT id FROM ${source})
       RETURNING issuer, subject, user_id, source, kc_email, kc_full_name, access_revoked_at
     ), reopened AS (
       INSERT INTO identity_requests (issuer, subject, email, full_name, origin)
       SELECT issuer, subject, coalesce(kc_email, ''), coalesce(kc_full_name, ''), 'kc_sync'
         FROM unlinked
       ON CONFLICT (issuer, subject) DO UPDATE
         SET status = 'pending', linked_user_id = NULL, decided_by = NULL, decided_at = NULL
       RETURNING id
     ), unlink_audit AS (
       INSERT INTO audit_log (action, entity_type, entity_id, metadata)
       SELECT 'sso.unlink', 'user', user_id::text,
              jsonb_build_object('via', '${via}', 'source', source, 'subject', subject,
                                 'wasRevoked', access_revoked_at IS NOT NULL)
         FROM unlinked
       RETURNING id
     )`;
}

/**
 * Заявки, так и не подтвердившие адрес (ADR 0072).
 *
 * Уходят в архив, а не удаляются: архив освобождает email (частичный уникальный индекс, ADR 0063),
 * то есть человек, у которого письмо потерялось в спаме, может зарегистрироваться заново тем же
 * адресом. Совсем сносит их потом обычная уборка отклонённых — по своему сроку хранения.
 *
 * Условие включает `email_verified_at IS NULL`: подтверждённая заявка ждёт решения администратора
 * сколько угодно — она уже доказала, что за адресом стоит человек, и срок ей не судья.
 */
export async function archiveUnverifiedRegistrations(
  client: RetentionClient,
  opts: { expiryDays: number; limit?: number },
): Promise<ExpiredRegistration[]> {
  if (!Number.isFinite(opts.expiryDays) || opts.expiryDays <= 0) return [];
  // One statement: the archive, the removal of the su10 link of an archived registrant and the return
  // of its request to `pending` commit together or not at all. A registrant the administrator linked
  // by hand (plan A6) would otherwise leave its request `linked` for good — the sync skips requests
  // that are not pending, and no route acts on one (ADR 0266, decision 9). It is what the archive
  // route does in the API (`releaseIdentityOfUserTx`), written out in SQL because the worker imports
  // no API code.
  const res = await client.query<ExpiredRegistration>(
    `WITH archived AS (
       UPDATE users SET deleted_at = now(), updated_at = now()
        WHERE id IN (
          SELECT id FROM users
           WHERE deleted_at IS NULL
             AND role IS NULL
             AND is_active = false
             AND email_verified_at IS NULL
             AND created_at < now() - ($1 || ' days')::interval
           ORDER BY created_at
           LIMIT $2
        )
        RETURNING id, email
     ), ${releaseIdentityCtes('archived', 'archive')}
     SELECT id, email FROM archived`,
    [String(opts.expiryDays), opts.limit ?? 200],
  );
  for (const row of res.rows) {
    // Актора нет и по существу: заявку закрыл срок, а не человек.
    await client.query(
      `INSERT INTO audit_log (action, entity_type, entity_id, metadata)
       VALUES ('user.archive_unverified', 'user', $1, jsonb_build_object('expiryDays', $2::int))`,
      [row.id, opts.expiryDays],
    );
  }
  return [...res.rows];
}

/**
 * Одна порция уборки. Порция ограничена по той же причине, что и у очистки незавершённых
 * загрузок: разовое удаление накопившегося не должно держать транзакцию.
 *
 * Клиент нужен выделенный (не пул): удаление и запись в журнал идут одной транзакцией — иначе
 * от учётки не осталось бы ни строки, ни следа. Каждая строка удаляется под своим SAVEPOINT:
 * ссылка, которой сегодня не бывает, иначе роняла бы всю порцию — и роняла бы каждый час.
 */
export async function purgeExpiredRegistrations(
  client: RetentionClient,
  opts: { ttlDays: number; limit?: number },
): Promise<RetentionResult> {
  const limit = opts.limit ?? 200;
  const candidates = await client.query<ExpiredRegistration>(
    `SELECT id, email FROM users
      WHERE deleted_at < now() - ($1 || ' days')::interval
        AND role IS NULL
        AND is_active = false
      ORDER BY deleted_at
      LIMIT $2`,
    [String(opts.ttlDays), limit],
  );
  const result: RetentionResult = { purged: [], skipped: [] };
  if (candidates.rows.length === 0) return result;

  await client.query('BEGIN');
  try {
    for (const row of candidates.rows) {
      await client.query('SAVEPOINT purge_user');
      try {
        // An archived account holds no link, except one archived before the worker learned to
        // release it: the request goes back to `pending` before the cascade deletes the link.
        await client.query(
          `WITH target AS (SELECT $1::uuid AS id), ${releaseIdentityCtes('target', 'purge')}
           SELECT 1`,
          [row.id],
        );
        await client.query('DELETE FROM users WHERE id = $1', [row.id]);
        // Журнал — единственное, что останется от строки: `audit_log.actor_user_id` объявлен
        // ON DELETE SET NULL, и события самой учётки после удаления остаются без актора.
        // Актора у этой записи нет и по существу: удалил срок, а не человек.
        await client.query(
          `INSERT INTO audit_log (action, entity_type, entity_id, metadata)
           VALUES ('user.purge_expired', 'user', $1,
                   jsonb_build_object('email', $2::text, 'ttlDays', $3::int))`,
          [row.id, row.email, opts.ttlDays],
        );
        await client.query('RELEASE SAVEPOINT purge_user');
        result.purged.push(row);
      } catch (e) {
        await client.query('ROLLBACK TO SAVEPOINT purge_user');
        if ((e as { code?: string }).code === '23503') {
          result.skipped.push(row);
          continue;
        }
        throw e;
      }
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  }
  return result;
}
