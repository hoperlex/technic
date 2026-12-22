import {
  KC_SYNC_FAILED_ERROR_CODE,
  KC_SYNC_UNAVAILABLE_ERROR_CODE,
  type IdentityRequestSyncResultDto,
  type IdentitySyncCountsDto,
} from '@technic/contracts';
import { config } from '../../config';
import { AppError } from '../../lib/errors';
import { pgErrorOf } from '../../lib/pg-error';
import { logger } from '../../logger';
import {
  applyAccessSync,
  applyHeldRevocations,
  hasHeldAbsent,
  needsConfirmation,
} from './access-sync';
import type { KcMember } from './kc-admin';
import { createKcAdminClient, KcAdminError, type KcAdminClient } from './kc-admin';

/**
 * Runs the su10 group sync: at API start, every `KC_ACCESS_SYNC_INTERVAL_SEC`, and on demand from
 * the tab «Заявки на доступ» (ADR 0266, stage 2; plan sections 5 and A5, A14).
 *
 * **Read, then apply.** The whole group is read first, holding no database client, and only a
 * complete read is applied (`access-sync.ts`). Any Admin API failure ends the run before the
 * database is touched, so an outage changes nothing.
 *
 * **Who may run at once.** In this process one run at a time: a second caller waits for the one in
 * flight and gets its result, so a double click is one round to Keycloak. Across processes the
 * advisory lock of the apply phase decides. An on-demand call within 15 s of the previous run, or of
 * the previous failure, is answered from that run and asks Keycloak for nothing.
 *
 * **Maintenance mode.** The gate of ADR 0157 covers only `/api/v1`, so the loop respects it
 * itself: while the mode is on it neither reads nor writes (plan A14).
 */

const THROTTLE_MS = 15_000;

let client: KcAdminClient | null = null;
let inFlight: Promise<IdentityRequestSyncResultDto> | null = null;
let lastRun: { at: number; counts: IdentitySyncCountsDto; error?: AppError } | null = null;
let loopTimer: NodeJS.Timeout | undefined;

/** The sync group is configured (`OIDC_ISSUER` and every `KC_*`). */
export function isAccessSyncConfigured(): boolean {
  return config.sso.sync.enabled;
}

function kcClient(): KcAdminClient {
  client ??= createKcAdminClient({
    issuer: config.sso.sync.issuer,
    adminApi: config.sso.sync.adminApi,
    clientId: config.sso.sync.clientId,
    clientSecret: config.sso.sync.clientSecret,
  });
  return client;
}

/** The steps of `KcAdminError` as a person reads them. */
const STEP_LABELS: Record<string, string> = {
  discovery: 'адрес выдачи токенов единого входа недоступен',
  'service client token': 'не выдан токен служебного клиента',
  'group lookup': 'не удалось найти группу доступа',
  'group members': 'не удалось прочитать участников группы',
};

/**
 * The text a person reads for a failed run: the step and the HTTP status of `KcAdminError`, and for
 * a group that is not there, that. Nothing the server said — its bodies carry personal data.
 */
function failure(e: unknown): AppError {
  let text = 'непредвиденная ошибка при чтении группы доступа';
  if (e instanceof KcAdminError) {
    const step = STEP_LABELS[e.step] ?? e.step;
    const status = e.status === null ? '' : ` (HTTP ${e.status})`;
    const group =
      e.detail === 'group not found'
        ? ': группа не найдена'
        : e.detail === 'issuer differs'
          ? ': issuer в ответе единого входа не совпал с OIDC_ISSUER — сверьте адрес realm'
          : '';
    text = `${step}${status}${group}`;
  }
  return new AppError(503, KC_SYNC_FAILED_ERROR_CODE, `Не удалось проверить доступы: ${text}`);
}

/** The phases of a pass as a person reads them; an unknown one is shown by its short name. */
const PHASE_LABELS: Record<string, string> = {
  refresh_links: 'обновление данных связей',
  refresh_view: 'обновление данных связи',
  revoke: 'отзыв доступа',
  revoke_link: 'отзыв доступа',
  restore: 'возврат доступа',
  members: 'заявки и привязка участников',
  member: 'заявки и привязка участников',
  withdraw: 'снятие заявок',
  withdraw_request: 'снятие заявок',
  in_group: 'отметка «в группе»',
  sweep: 'закрытие сессий',
  sweep_user: 'закрытие сессий',
};

/**
 * A pass with a failed account or phase is not a successful pass, whatever it managed to do: the
 * administrator pressing «Проверить доступы» must not read a green answer over a revocation that did
 * not happen. The text names the phases; the log lines of the pass have the ids and the codes.
 */
function incompleteRun(counts: IdentitySyncCountsDto): AppError {
  const phases = [...new Set(counts.failedPhases.map((p) => PHASE_LABELS[p] ?? p))].join(', ');
  return new AppError(
    503,
    KC_SYNC_FAILED_ERROR_CODE,
    `Проход выполнен не полностью: сбоев ${counts.failed} (${phases}). Остальное применено; подробности в журнале сервера`,
  );
}

async function runOnce(): Promise<IdentityRequestSyncResultDto> {
  let members: KcMember[];
  let confirm: KcMember[] | undefined;
  try {
    members = await kcClient().groupMembers(config.sso.sync.group);
  } catch (e) {
    const error = failure(e);
    lastRun = { at: Date.now(), counts: emptyCounts(), error };
    throw error;
  }
  // Keycloak pages by offset: a member removed from the group WHILE its pages are read shifts a
  // neighbour past every page, and a person who is still there would be revoked, or their request
  // withdrawn, as absent. So when this read would do either, the group is read again and only a
  // person absent from both reads is acted on. No HTTP under the lock: the second read comes before
  // it, and a quiet group costs one read.
  //
  // The question is a database read and is asked OUTSIDE the Keycloak try: a database failure is not
  // a Keycloak failure and must not be reported to the administrator as one.
  const confirmNeeded = await needsConfirmation(config.sso.sync.issuer, members);
  if (confirmNeeded) {
    try {
      confirm = await kcClient().groupMembers(config.sso.sync.group);
    } catch (e) {
      const error = failure(e);
      lastRun = { at: Date.now(), counts: emptyCounts(), error };
      throw error;
    }
  }
  const applied = await applyAccessSync(config.sso.sync.issuer, members, confirm);
  if (applied.outcome === 'busy') {
    // Another instance is applying a pass; its result is what the list will show. Not remembered,
    // so the next call does not hide behind a run that applied nothing.
    return { ...emptyCounts(), outcome: 'busy' };
  }
  logger.info(applied.counts, 'Сверка группы доступа su10');
  if (applied.counts.failed > 0) {
    // Not stored as a success: the throttle would answer the next call from it and hide the failure.
    const error = incompleteRun(applied.counts);
    lastRun = { at: Date.now(), counts: applied.counts, error };
    throw error;
  }
  lastRun = { at: Date.now(), counts: applied.counts };
  return { ...applied.counts, outcome: 'applied' };
}

function emptyCounts(): IdentitySyncCountsDto {
  return {
    created: 0,
    linked: 0,
    updated: 0,
    withdrawn: 0,
    revoked: 0,
    restored: 0,
    conflicts: 0,
    held: 0,
    failed: 0,
    failedPhases: [],
  };
}

/**
 * One sync on demand. Throws `409 kc_sync_unavailable` without the sync group and
 * `503 kc_sync_failed` (with a text) when Keycloak could not be read.
 */
export async function syncAccessOnDemand(): Promise<IdentityRequestSyncResultDto> {
  if (!isAccessSyncConfigured()) {
    throw new AppError(
      409,
      KC_SYNC_UNAVAILABLE_ERROR_CODE,
      'Сверка с единым входом не настроена на этом сервере',
    );
  }
  if (inFlight) {
    const shared = await inFlight;
    return { ...shared, outcome: 'throttled' };
  }
  if (lastRun && Date.now() - lastRun.at < THROTTLE_MS) {
    if (lastRun.error) throw lastRun.error;
    return { ...lastRun.counts, outcome: 'throttled' };
  }
  inFlight = runOnce().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/**
 * «Применить отзыв» of the brake: reads the whole group again first and applies the hold against
 * that read (`applyHeldRevocations`). Without the sync group it cannot read, so it answers
 * `409 kc_sync_unavailable`; a failed read answers `503 kc_sync_failed` and applies nothing. It does
 * not touch the 15 s throttle of the pass: it is one administrator's click on a decision, not a poll.
 */
export async function applyHeldOnDemand(
  actorUserId: string,
): Promise<{ outcome: 'busy' } | { outcome: 'applied'; count: number; released: number }> {
  if (!isAccessSyncConfigured()) {
    throw new AppError(
      409,
      KC_SYNC_UNAVAILABLE_ERROR_CODE,
      'Сверка с единым входом не настроена на этом сервере',
    );
  }
  let members: KcMember[];
  let confirm: KcMember[] | undefined;
  try {
    members = await kcClient().groupMembers(config.sso.sync.group);
  } catch (e) {
    throw failure(e);
  }
  // The same paging argument as a pass: when this read would revoke a held link, read once more and
  // revoke only the links whose person is absent from both.
  if (await hasHeldAbsent(config.sso.sync.issuer, members)) {
    try {
      confirm = await kcClient().groupMembers(config.sso.sync.group);
    } catch (e) {
      throw failure(e);
    }
  }
  return applyHeldRevocations(actorUserId, config.sso.sync.issuer, members, confirm);
}

export type TickOutcome = 'off' | 'maintenance' | 'done' | 'busy' | 'failed';

/**
 * One turn of the loop. Never throws: a failed read is a warning in the log (the step and status,
 * never a body) and the next turn tries again. It does not honour the 15 s throttle — the interval
 * is the pacing — but it does share the in-flight run, so it never starts a second one.
 */
export async function tickAccessSync(): Promise<TickOutcome> {
  if (!isAccessSyncConfigured()) return 'off';
  if (config.maintenance.enabled) return 'maintenance';
  if (inFlight) return 'busy';
  try {
    inFlight = runOnce().finally(() => {
      inFlight = null;
    });
    const result = await inFlight;
    return result.outcome === 'busy' ? 'busy' : 'done';
  } catch (e) {
    // The code of a failure is what the runbook promises to show. An `AppError` has its own (and a
    // message that is safe: step and status); anything else gets its class and the database's code
    // and constraint, never its message — that may carry a row.
    const pg = pgErrorOf(e);
    logger.warn(
      {
        err:
          e instanceof AppError
            ? { code: e.code, message: e.message }
            : {
                name: e instanceof Error ? e.name : 'error',
                ...(pg ? { code: pg.code, constraint: pg.constraint, table: pg.table } : {}),
              },
      },
      'Сверка группы доступа su10 не выполнена',
    );
    return 'failed';
  }
}

/**
 * Starts the loop at API start: a first run at once and then every `KC_ACCESS_SYNC_INTERVAL_SEC`.
 * Not awaited by the caller: an open port must not depend on Keycloak. The timer is `unref`'d so it
 * never holds the process, and a second call does nothing — two timers would double the reads.
 */
export function startAccessSyncLoop(): void {
  if (loopTimer) return;
  if (!isAccessSyncConfigured()) {
    logger.info('Сверка группы доступа su10 выключена: KC_* не заданы');
    return;
  }
  void tickAccessSync();
  loopTimer = setInterval(() => void tickAccessSync(), config.sso.sync.intervalSec * 1000);
  loopTimer.unref();
}

export function stopAccessSyncLoop(): void {
  if (!loopTimer) return;
  clearInterval(loopTimer);
  loopTimer = undefined;
}

/** Only for tests: the state is module-level, and each scenario starts with a fresh client and no throttle. */
export function resetAccessSyncState(): void {
  client = null;
  inFlight = null;
  lastRun = null;
  stopAccessSyncLoop();
}
