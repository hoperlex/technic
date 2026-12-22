/**
 * The session check: «is this browser signed in, and as whom» — the one sequence behind both the
 * bootstrap of a tab and the re-check of any 401 (ADR 0261, decision 9).
 *
 * `/auth/me`; on a 401 one exchange (`POST /auth/session`), which turns the refresh cookie of a
 * browser that has not visited since before the cookie session into a session; then `/auth/me`
 * again. One sequence for both callers, because a second copy would diverge: the re-check used to be
 * a plain `/auth/me`, and that would have thrown every loaded tab to the login form after a
 * rollback, because the old server answers that `/auth/me` with a 401 before the exchange could say
 * «404, the server is older than this client».
 *
 * The requests inside the sequence are not re-checked in turn (`sendRequest` judges nothing).
 */
import { PORTAL_SESSION_ERROR_CODES } from './portalSession';
import {
  adoptUser,
  clear,
  clearOlderServerGuard,
  currentGeneration,
  expireIfCurrent,
  reloadForAccountSwitch,
  reloadForOlderServer,
} from './session';
import {
  failureKind,
  isApiError,
  readMe,
  sendRequest,
  type ApiError,
  type MeAnswer,
} from './transport';

export type SessionCheck =
  /** Signed in; `user` is the body of `/auth/me`, `id` its account. */
  | { status: 'user'; user: unknown; id: string }
  /** No session, and no way to make one from what the browser holds. */
  | { status: 'signedOut' }
  /**
   * The server gave no verdict (a failover, a dropped connection, the rate limit of the session
   * routes): the session is as it was, and waiting can cure it.
   */
  | { status: 'unavailable' }
  /** The portal is closed for maintenance; it has its own screen and its own reset of the bootstrap. */
  | { status: 'maintenance' }
  /** An su10 session refused a background look for inactivity: nothing is revoked, nothing is known. */
  | { status: 'idle' }
  /** The server is older than this client; the page is reloading. */
  | { status: 'serverOlder' }
  /** The answer came to another session: it may be neither applied nor announced. */
  | { status: 'stale' }
  /** The server answered with something that is neither a session nor a refusal of one. */
  | { status: 'failed' };

/**
 * What the exchange (`POST /auth/session`) came to, as far as the sequence is concerned:
 * - `look`: it made a session, or said there is none to make (401 `no_session`), or refused for good
 *   (any other 401 — the token is revoked, expired or unknown — and any 4xx that is not a rate
 *   limit: `origin_mismatch`, `cross_site_refused`, ...). Either way one more look at `/auth/me`
 *   decides: after any 401 of the exchange another tab may have succeeded.
 * - `inFlight`: 401 `refresh_in_flight`, another tab rotated the token a moment ago and has not
 *   stored it yet.
 * - `serverOlder`: 404, the server is older than this client.
 * - a check to return as it is: no verdict (maintenance, a server that cannot answer, or a 5xx or an
 *   unreadable answer that waiting is not known to cure — ADR 0233: a 500 is a bug).
 */
type ExchangeAnswer = 'look' | 'inFlight' | 'serverOlder' | SessionCheck;

/**
 * Pauses between exchange attempts while another tab is rotating the same token. They add up to the
 * 30 s of the server's rule (ADR 0261, decision 6): by then the token replaced a moment ago is no
 * longer «in flight», and one more attempt would be a replay of a spent token that the server
 * answers by revoking the winner's session.
 */
const IN_FLIGHT_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000];
/**
 * An exchange sent when the window has nearly run out would arrive after it: the clock of the server
 * starts at its own rotation, the pauses here start at the first answer, and a request takes time.
 * So the loop stops two seconds early; the last look at `/auth/me` that follows costs nothing.
 */
const IN_FLIGHT_WINDOW_MS = 30_000 - 2_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function exchangeSession(): Promise<ExchangeAnswer> {
  try {
    // A background request like every other one the portal makes to look after its own session.
    await sendRequest('/auth/session', { method: 'POST', background: true, identity: true });
    return 'look';
  } catch (error) {
    const kind = failureKind(error);
    if (kind !== 'other') return { status: kind };
    if (!isApiError(error)) return { status: 'failed' };
    const { status, code } = error;
    if (status === 404) return 'serverOlder';
    if (status === 401) {
      return code === PORTAL_SESSION_ERROR_CODES.refreshInFlight ? 'inFlight' : 'look';
    }
    // The rate limit never gets here (`failureKind` took it as transient); the rest of the 4xx is a
    // verdict. Reading it as «no verdict» would keep a dead session on the screen.
    return status >= 400 && status < 500 ? 'look' : { status: 'failed' };
  }
}

/** `/auth/me` answered with anything but a refusal of the session. */
function outcomeOf(me: Exclude<MeAnswer, { status: 'denied' }>): SessionCheck {
  // The server answered as a current one: a later rollback may reload again.
  if (me.status === 'user') clearOlderServerGuard();
  return me;
}

async function run(): Promise<SessionCheck> {
  const startedAt = currentGeneration();
  const stale: SessionCheck = { status: 'stale' };
  const isStale = () => startedAt !== currentGeneration();

  let exchange: ExchangeAnswer = 'look';
  let firstAnswerAt = 0;
  const windowIsOver = () => Date.now() - firstAnswerAt >= IN_FLIGHT_WINDOW_MS;
  // The first pass is the sequence itself; each further pass is a retry of an exchange that
  // answered `inFlight`, after the next of the pauses.
  for (let attempt = 0; attempt <= IN_FLIGHT_DELAYS_MS.length; attempt += 1) {
    if (attempt > 0) {
      if (windowIsOver()) break;
      await sleep(IN_FLIGHT_DELAYS_MS[attempt - 1]!);
      if (isStale()) return stale;
      // Checked AFTER the pause: the last pause ends at the edge of the window, and an exchange sent
      // there is a replay of a spent token, which the server reads as reuse and answers by revoking
      // the family.
      if (windowIsOver()) break;
    }
    /*
     * Read before EVERY exchange and stop on a 200: a parallel tab may have stored a session
     * meanwhile, and an exchange retried with the spent token would turn into reuse once the 30 s
     * pass and revoke that session.
     */
    const me = await readMe();
    if (isStale()) return stale;
    if (me.status !== 'denied') return outcomeOf(me);
    exchange = await exchangeSession();
    if (isStale()) return stale;
    if (exchange !== 'inFlight') break;
    if (attempt === 0) firstAnswerAt = Date.now();
  }

  if (exchange === 'serverOlder') {
    // Once per tab: a second pass over the same refusal is just a refusal.
    return reloadForOlderServer() ? { status: 'serverOlder' } : { status: 'signedOut' };
  }
  if (typeof exchange === 'object') return exchange;
  const me = await readMe();
  if (isStale()) return stale;
  return me.status === 'denied' ? { status: 'signedOut' } : outcomeOf(me);
}

let running: { generation: number; promise: Promise<SessionCheck> } | null = null;

/**
 * Run the sequence once for every caller that asks while it is running. Several requests meeting a
 * 401 together would otherwise exchange the same refresh token in parallel, and the second exchange
 * is exactly the `refresh_in_flight` the sequence has to wait out. A caller of another session does
 * not share: its answer would be stale by construction.
 */
export function checkSession(): Promise<SessionCheck> {
  const generation = currentGeneration();
  if (running && running.generation === generation) return running.promise;
  const promise = run().finally(() => {
    if (running?.promise === promise) running = null;
  });
  running = { generation, promise };
  return promise;
}

/** What a finished check means for a tab that holds an account. */
export type CheckVerdict =
  /** The same account, the same session: it is alive (the answer's account has been published). */
  | 'alive'
  /** Another account is signed in in this browser: the page is reloading. */
  | 'switched'
  /** There is no session any more: it has been ended. */
  | 'ended'
  /** The server could not say; the session is left as it was. */
  | 'unavailable'
  /** Nothing to conclude: the page is reloading, the session changed meanwhile, or no verdict. */
  | 'inconclusive';

/**
 * Apply the result of a check to the tab that asked for it. The one place that decides it, for the
 * re-check of a 401 and for the look at a tab that has come back to the screen alike (ADR 0261,
 * decision 9): the two must not read the same answer differently. A bare `/auth/me` answer is read
 * the same way (the recovery of a lost CSRF cookie), where a refusal of the session is no verdict.
 *
 * Only a refusal from the sequence ends the session. Another account found with the session number
 * unchanged is NOT an end (`adoptUser`).
 */
export function settleCheck(
  check: SessionCheck | MeAnswer,
  startedAt: number,
  expectedUser: string,
): CheckVerdict {
  switch (check.status) {
    case 'user':
      return adoptUser(check.id, check.user, startedAt, expectedUser);
    case 'signedOut':
      // Without this the page stays on screen as signed in, and every action answers «Требуется
      // авторизация»: the message is right, but it reads as a broken print or export, not as the end
      // of the session. A session of another generation is not ours to end (`expireIfCurrent`).
      expireIfCurrent(startedAt);
      return 'ended';
    case 'unavailable':
    case 'maintenance':
      return 'unavailable';
    default:
      // `serverOlder` (the page is reloading), `stale` (another session took over), `failed` (no
      // verdict) and `denied` (a bare `/auth/me` has no sequence to end the session by): the session
      // is left alone.
      return 'inconclusive';
  }
}

/** The sign-in was overtaken by another one in this browser; the person signs in again. */
const SESSION_CHANGED = {
  code: 'session_changed',
  message: 'Учётная запись в браузере сменилась. Повторите вход.',
  status: 409,
} as ApiError;

/** Short pauses: the sign-in has succeeded, and the person is waiting for the portal to open. */
const CONFIRM_DELAYS_MS = [500, 1_000, 2_000];

/**
 * Confirm a sign-in by `/auth/me` before the tab believes it (ADR 0261, decision 9). Returns the
 * account `/auth/me` reported, or `null` when the server gave no verdict.
 *
 * Only a 401 means something — the server did not accept the cookie it has just set, which is a
 * server older than this client (a rollback of stage 1): the session is ended and one reload fetches
 * the old client, and the refusal is thrown. A server that cannot answer right now is waited out a
 * few times; if it still cannot, `null` tells the caller to go on with the account the sign-in
 * itself returned, because the browser IS signed in and an error under the login form would tell
 * the person the opposite. The maintenance gate is the same: the boundary has been told (`readMe`
 * goes through the transport) and takes the screen over.
 *
 * Two outcomes void the sign-in, and both throw `session_changed`: another sign-in or sign-out took
 * the session over (a session of another number is not ours to end, so it is left alone), or the
 * browser holds another account than the sign-in returned. Cookies are shared: another tab may have
 * signed in as somebody else a moment after this sign-in, and taking that account in silence would
 * show it under the one the person typed. The other account's reload has begun.
 */
export async function confirmSignIn(accountId: string): Promise<unknown> {
  const startedAt = currentGeneration();
  for (let attempt = 0; ; attempt += 1) {
    const me = await readMe();
    if (startedAt !== currentGeneration()) throw SESSION_CHANGED;
    if (me.status === 'user') {
      if (me.id !== accountId) {
        reloadForAccountSwitch();
        clear();
        throw SESSION_CHANGED;
      }
      clearOlderServerGuard();
      return me.user;
    }
    if (me.status === 'denied') {
      clear();
      reloadForOlderServer();
      throw me.error;
    }
    if (me.status !== 'unavailable' || attempt >= CONFIRM_DELAYS_MS.length) return null;
    await sleep(CONFIRM_DELAYS_MS[attempt]!);
  }
}

/** For tests: no sequence left running from the previous test. */
export function __resetSessionCheckForTests(): void {
  running = null;
}
