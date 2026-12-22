/**
 * The bottom of the portal's HTTP: the address, the headers, one request with no session logic and
 * the reading of a refusal.
 *
 * It is a module of its own because two callers need it and one of them needs the other. `http.ts`
 * decides what a 401 or a lost CSRF cookie means and calls the session check (`sessionCheck.ts`);
 * the session check talks to the server through here. Were this code in `http.ts`, the two would
 * import each other.
 *
 * The address of the API is not handed out on purpose. A link to a protected route built in markup
 * would open the API in a new tab, outside the portal's error handling (the maintenance screen, the
 * version gate, the session check). Downloads go through `apiDownload` for that reason.
 */
import {
  clientRequestHeaders,
  isClientUpgradeResponse,
  requireClientUpgrade,
} from './clientContract';
import {
  enterMaintenanceMode,
  isMaintenanceModeActive,
  isMaintenanceModeExempt,
  isMaintenanceModeResponse,
  maintenanceModeState,
  readMaintenanceModeNotice,
  MAINTENANCE_MODE_CODE,
  MAINTENANCE_MODE_MESSAGE,
  MAINTENANCE_MODE_STATUS,
} from './maintenance';
import {
  AUTH_CHANGED_HEADER,
  BACKGROUND_HEADER,
  CSRF_HEADER,
  EXPECTED_USER_HEADER,
  SSO_IDLE_ERROR_CODE,
  SSO_UNAVAILABLE_ERROR_CODE,
} from './portalSession';
import { adoptUser, currentGeneration, currentUserId, readCsrfToken, userIdOf } from './session';
import { __resetSsoStateForTests, isIdlePaused, pauseForIdle, setSsoUnavailable } from './ssoState';

/** The tab could not reach the server; the session is intact and the action may be repeated. */
export const SERVER_UNREACHABLE_CODE = 'server_unreachable';
export const SERVER_UNREACHABLE_MESSAGE = 'Нет связи с сервером. Повторите через несколько секунд.';

const BASE = (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? '/api/v1';

const ME_PATH = '/auth/me';

export interface ApiError {
  code: string;
  message: string;
  fields?: Record<string, string>;
  /**
   * A refusal read by a machine, not by a person. It was introduced for the waybill issue handshake
   * (R21 of `docs/route-trips-plan.md`): the 409 `waybill_ack_required` carries the list of warnings
   * and a fresh fingerprint, and without this field neither would reach the confirmation window —
   * the message is read by a human, while the fingerprint goes back to the server untouched.
   *
   * The type is wide on purpose: the transport does not know the routes, and the shape of its own
   * `details` is described by the contract of each one (`WaybillAckRequiredDetails`). The caller
   * parses it, where it knows what it expected.
   */
  details?: unknown;
  requestId?: string;
  status: number;
}

export function isApiError(e: unknown): e is ApiError {
  return typeof e === 'object' && e !== null && 'code' in e && 'status' in e;
}

/** A failed response cannot prove that the server did not commit the write. */
export function mayHaveCommittedWrite(error: unknown): boolean {
  return !isApiError(error) || error.status >= 500;
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  query?: Record<string, unknown>;
  /**
   * Do not run the session re-check on a 401 (for the endpoints of signing in and the like: they
   * are asked by someone who has no session to re-check, and a refusal there is an answer).
   */
  noRecheck?: boolean;
  /**
   * The request asks the server WHO is signed in (or signs in, or out), so it must not claim to
   * know: the transport sends the account the tab shows in `X-Expected-User` on everything else, and
   * the server refuses a request whose claim differs from the session's account. An identity
   * request that carried the claim could never discover that the account has changed — it would be
   * refused for asking. Set by `/auth/me` of the bootstrap, the re-checks and the looks, by the
   * exchange, by the sign-in and the sign-out.
   */
  identity?: boolean;
  /**
   * Nobody is waiting for this request: polling, batches, anything a tab sends by itself. The
   * header it adds lets the server tell activity from a tab left open (ADR 0261, decision 9: the
   * single sign-on session of stage 3 does not count it, so an abandoned tab cannot keep it alive).
   */
  background?: boolean;
  /**
   * Extra request headers. Introduced for the `Idempotency-Key` of the driver cabinet (ADR 0103):
   * an idempotency key is a property of the attempt, not of its body, and repeating it in the body
   * would give the server two answers to «is this the same send or a new one». The transport owns
   * `Content-Type`, the CSRF header and the client version, so those override whatever is passed.
   */
  headers?: Record<string, string>;
  /**
   * Cancellation and deadline of the request (ADR 0148). Needed where the answer is awaited for a
   * long time — today the waybill print: the tab must both stop waiting and stop the server's work
   * when the person closes the window. Without a signal the request outlives the window: the
   * browser holds the connection and the server finishes a form nobody will collect.
   */
  signal?: AbortSignal;
}

function buildUrl(path: string, query?: Record<string, unknown>): string {
  const url = new URL(`${BASE}${path}`, window.location.origin);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
  }
  return url.toString();
}

/** Methods that change nothing: the server asks no CSRF token for them (ADR 0261, decision 3). */
const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

async function doFetch(url: string, options: RequestOptions): Promise<Response> {
  // The caller's headers go first: the body type, the client version and the CSRF token are set by
  // the transport, and the caller has no way to replace them — otherwise one screen could send a
  // request in someone else's name or in a foreign encoding. The version is declared by the build,
  // not by a screen.
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = { ...options.headers, ...clientRequestHeaders() };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.background) headers[BACKGROUND_HEADER] = '1';
  /*
   * The tab says whom it believes it is (ADR 0261, decision 9). The cookie is shared by every tab of
   * the browser, so a sign-in as another account in one tab turns every other tab into that account
   * without any of them noticing; the server compares this claim with the session's account and
   * refuses a mismatch before anything is read or written. Never sent empty — the server counts an
   * empty claim as a mismatch — so a tab that holds no account sends nothing.
   */
  const claimed = currentUserId();
  if (!options.identity && claimed) headers[EXPECTED_USER_HEADER] = claimed;
  if (!SAFE_METHODS.has(method.toUpperCase())) {
    // Read now, not at startup: the server re-issues the cookie, and a copy would go stale.
    const csrf = readCsrfToken();
    if (csrf) headers[CSRF_HEADER] = csrf;
  }
  return fetch(url, {
    method,
    // Named, though it is the default for fetch: a base URL on another origin must never carry the
    // session cookie by accident.
    credentials: 'same-origin',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: options.signal,
  });
}

/**
 * The portal is closed for maintenance — the request is NOT SENT AT ALL, the refusal is built on the
 * spot.
 *
 * Short-circuiting here is not an optimisation. The stub unmounts the portal, but a window has many
 * tabs, and each would keep refreshing its lists in the background until its last request: during a
 * window the server either answers 503 to each of them or is stopped by `--cutover` and does not
 * answer at all, so this is wasted work against a closed API. The refusal has the same shape as the
 * gate's own: the caller does not know about the mode and must not, and the conversation with the
 * person is held by the stub above everything.
 *
 * The only thing that goes through a closed portal is the sign-out; its reason is named at
 * `isMaintenanceModeExempt`.
 */
function refuseWhileClosed(path: string, method: string): void {
  if (!isMaintenanceModeActive()) return;
  if (isMaintenanceModeExempt(method, path)) return;
  const { reason, until } = maintenanceModeState();
  throw {
    code: MAINTENANCE_MODE_CODE,
    message: MAINTENANCE_MODE_MESSAGE,
    details: { reason, until },
    status: MAINTENANCE_MODE_STATUS,
  } as ApiError;
}

/**
 * A background request of an su10 session that the server has refused for inactivity (401 `idle`)
 * is NOT sent again until the person acts: the refusal is built on the spot, in the server's shape,
 * so every caller reads the same answer whether it came from the wire or from here.
 *
 * Only requests nobody waits for and that are not about the session itself (`identity`): the look
 * at `/auth/me` and the exchange must always reach the server, or a paused tab could not tell a
 * live session from a dead one.
 */
function refuseWhileIdle(options: RequestOptions): void {
  if (!options.background || options.identity || !isIdlePaused()) return;
  throw {
    code: SSO_IDLE_ERROR_CODE,
    message: 'Обновление приостановлено до первого действия',
    status: 401,
  } as ApiError;
}

/** The refusal in the portal's shape, with the side effects of the gates that speak through it. */
async function readRefusal(res: Response): Promise<ApiError> {
  let body: Partial<ApiError> = {};
  try {
    body = (await res.json()) as Partial<ApiError>;
  } catch {
    body = { code: 'error', message: res.statusText };
  }
  /*
   * The client version gate (ADR 0146, decision 7): this tab's build is below the server's floor and
   * will not work any more — neither this request nor the next ones. The refusal is still thrown as
   * an ordinary error: the caller does not know about the gate and must not, and the conversation
   * with the person is held by the screen over everything (`components/AppUpdateBanner.tsx`).
   */
  if (isClientUpgradeResponse(res.status, body.code)) requireClientUpgrade();
  /*
   * The maintenance mode gate (`docs/maintenance-mode-plan.md`, §4.5): the portal is closed as a
   * whole. The flag is raised at once, without waiting for the next poll of the status file — that
   * is why the 503 is a second channel. A refusal cannot lower it: only the file, which survives
   * the stop of the API, confirms the end of the work.
   */
  if (isMaintenanceModeResponse(res.status, body.code)) {
    enterMaintenanceMode(readMaintenanceModeNotice(body.details));
  }
  /*
   * The su10 session's two answers that must not be read as «the session is over» (plan §6 «Web»):
   * `idle` pauses the background requests until the first action, `sso_unavailable` raises the
   * notice with the password sign-in. Raised here, like the gates above, because the request that
   * met them is any request.
   */
  if (res.status === 401 && body.code === SSO_IDLE_ERROR_CODE) pauseForIdle();
  if (res.status === 503 && body.code === SSO_UNAVAILABLE_ERROR_CODE) setSsoUnavailable(true);
  return {
    code: body.code ?? 'error',
    message: body.message ?? 'Ошибка запроса',
    fields: body.fields,
    details: body.details,
    requestId: body.requestId,
    status: res.status,
  };
}

/** One round trip: the answer as it came, and its refusal in the portal's shape when it is one. */
async function roundTrip(
  path: string,
  options: RequestOptions,
): Promise<{ res: Response; refusal: ApiError | null }> {
  refuseWhileClosed(path, options.method ?? 'GET');
  refuseWhileIdle(options);
  const res = await doFetch(buildUrl(path, options.query), options);
  return { res, refusal: res.ok ? null : await readRefusal(res) };
}

/**
 * One request, with no judgement about the session: a refusal is thrown as it came. What a 401 or a
 * lost CSRF cookie means is decided by the caller (`http.ts`), which may ask the session check — and
 * the session check is itself made of requests like this one, which must not be re-checked in turn.
 */
export async function sendRequest(path: string, options: RequestOptions): Promise<Response> {
  const { res, refusal } = await roundTrip(path, options);
  if (res.headers.get(AUTH_CHANGED_HEADER) === '1') scheduleUserReread();
  if (refusal) throw refusal;
  return res;
}

/** What went wrong with a request, as far as «wait and ask again» is concerned. */
export type FailureKind = 'maintenance' | 'unavailable' | 'other';

/**
 * Statuses of a server that is there but cannot answer now: nginx without a live API (502), the API
 * without a database (503 `db_unavailable`), nginx giving up on the API (504), and 429, the rate
 * limit of the session routes (10 a minute per address, shared with sign-in). A 500 is not one of
 * them: that is a bug, and repeating would not cure it.
 */
const WAIT_STATUSES: readonly number[] = [429, 502, 503, 504];

/**
 * Whether waiting can cure the failure. No answer at all (`fetch` rejects with a `TypeError`) and the
 * statuses above can; the maintenance gate's 503 is told apart because the window has its own
 * screen and its own reset of the bootstrap, and a retry loop in front of it would never end.
 *
 * The 429 is here because a whole office sits behind one address: right after a deploy every tab
 * reloads, all of them exchange a refresh cookie within a minute, and the limit refuses some. That
 * says nothing about the session — it must neither end it nor show the login form, only wait.
 */
export function failureKind(error: unknown): FailureKind {
  if (error instanceof TypeError) return 'unavailable';
  if (!isApiError(error)) return 'other';
  if (isMaintenanceModeResponse(error.status, error.code)) return 'maintenance';
  /*
   * Keycloak being unreachable for too long is also a 503, but waiting is exactly what the server
   * has already done for the whole `OIDC_MAX_OFFLINE_SEC`: a bootstrap that retried would loop
   * forever behind a screen that offers the way out (the password). It is read as a refusal.
   */
  if (error.status === 503 && error.code === SSO_UNAVAILABLE_ERROR_CODE) return 'other';
  return WAIT_STATUSES.includes(error.status) ? 'unavailable' : 'other';
}

/** What `/auth/me` said. */
export type MeAnswer =
  | { status: 'user'; user: unknown; id: string }
  /** 401: the cookies the browser holds name no live session. */
  | { status: 'denied'; error: ApiError }
  | { status: 'maintenance' }
  | { status: 'unavailable' }
  /** 401 `idle`: nobody used the tab for a while; nothing is revoked, and the session is not over. */
  | { status: 'idle' }
  | { status: 'failed' };

/**
 * Ask the server who is signed in. It also re-issues the CSRF cookie, which is why the recovery of
 * a lost one is exactly this call and nothing more.
 *
 * Always a background request: every caller is the portal looking after its own session (the
 * bootstrap, the re-check of a 401, the recovery of a lost CSRF cookie, the re-read on the
 * rights-changed signal, the look at a tab that has come back to the screen), and none is a person's
 * action. The single sign-on session of stage 3 counts only the person's requests as activity.
 */
export async function readMe(): Promise<MeAnswer> {
  try {
    // Not `sendRequest`: `/auth/me` stores the version it reported and never carries the
    // rights-changed signal, so it is not watched — a re-read that could schedule a re-read would
    // be a loop waiting for a server bug. It is also why this is not a flag of `sendRequest`: the
    // timer ratchet (`scripts/quality.mjs`) reads a timer whose callback can reach its own scheduler
    // as a poller, and a flag would make `readMe` reach it.
    const { res, refusal } = await roundTrip(ME_PATH, { background: true, identity: true });
    if (refusal) throw refusal;
    const user: unknown = await res.json();
    const id = userIdOf(user);
    // The session is known to the server and its su10 part answers again.
    if (id !== null) setSsoUnavailable(false);
    return id === null ? { status: 'failed' } : { status: 'user', user, id };
  } catch (error) {
    const kind = failureKind(error);
    if (kind !== 'other') return { status: kind };
    if (isApiError(error) && error.status === 401 && error.code === SSO_IDLE_ERROR_CODE) {
      return { status: 'idle' };
    }
    return isApiError(error) && error.status === 401
      ? { status: 'denied', error }
      : { status: 'failed' };
  }
}

/**
 * Pause that gathers a burst of answers into one re-read. A page load fires many requests at once,
 * and the server marks every answer while the account's rights are ahead of what the tab was told.
 */
const REREAD_DELAY_MS = 250;

/** Set from the scheduling of a re-read until it has finished: one re-read at a time. */
let rereadTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * `X-Auth-Changed: 1` — the rights of the account changed since the tab was last told (ADR 0261,
 * decision 7). While a re-read is waiting or in flight, answers that carry the signal add nothing,
 * and once it has stored the version on the server the signal stops by itself.
 */
function scheduleUserReread(): void {
  if (rereadTimer !== null) return;
  rereadTimer = setTimeout(() => {
    void rereadUser().finally(() => {
      rereadTimer = null;
    });
  }, REREAD_DELAY_MS);
}

async function rereadUser(): Promise<void> {
  const startedAt = currentGeneration();
  const expected = currentUserId();
  // A tab with no account has nothing to refresh, and the next sign-in reads everything anyway.
  if (expected === null) return;
  const me = await readMe();
  // A failed re-read is not an event: the server keeps marking answers until it succeeds.
  if (me.status === 'user') adoptUser(me.id, me.user, startedAt, expected);
}

/** For tests: no re-read left pending from the previous test. */
export function __resetTransportForTests(): void {
  __resetSsoStateForTests();
  if (rereadTimer !== null) clearTimeout(rereadTimer);
  rereadTimer = null;
}
