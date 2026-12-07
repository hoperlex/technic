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
import { clearOlderServerGuard, currentGeneration, reloadForOlderServer } from './session';
import { failureKind, isApiError, readMe, sendRequest, type MeAnswer } from './transport';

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
  /** The server is older than this client; the page is reloading. */
  | { status: 'serverOlder' }
  /** The answer came to another session: it may be neither applied nor announced. */
  | { status: 'stale' }
  /** The server answered with something that is neither a session nor a refusal of one. */
  | { status: 'failed' };

type ExchangeAnswer =
  | 'created'
  /** 401 `no_session`: the browser holds no refresh cookie to exchange. */
  | 'noSession'
  /** 401 `refresh_in_flight`: another tab rotated the token a moment ago and has not stored it yet. */
  | 'inFlight'
  /** Any other 401: the token is revoked, expired or unknown. */
  | 'rejected'
  | 'serverOlder'
  | 'maintenance'
  | 'unavailable'
  | 'failed';

/**
 * Pauses between exchange attempts while another tab is rotating the same token. They add up to the
 * 30 s of the server's rule (ADR 0261, decision 6): by then the token replaced a moment ago is no
 * longer «in flight», and one more attempt would be a replay of a spent token that the server
 * answers by revoking the winner's session.
 */
const IN_FLIGHT_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000];
const IN_FLIGHT_WINDOW_MS = 30_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function exchangeSession(): Promise<ExchangeAnswer> {
  try {
    await sendRequest('/auth/session', { method: 'POST' });
    return 'created';
  } catch (error) {
    const kind = failureKind(error);
    if (kind !== 'other') return kind;
    if (!isApiError(error)) return 'failed';
    if (error.status === 404) return 'serverOlder';
    if (error.status !== 401) return 'failed';
    if (error.code === PORTAL_SESSION_ERROR_CODES.refreshInFlight) return 'inFlight';
    return error.code === PORTAL_SESSION_ERROR_CODES.noSession ? 'noSession' : 'rejected';
  }
}

/** `/auth/me` answered with anything but a refusal of the session. */
function outcomeOf(me: Exclude<MeAnswer, { kind: 'denied' }>): SessionCheck {
  if (me.kind === 'user') {
    // The server answered as a current one: a later rollback may reload again.
    clearOlderServerGuard();
    return { status: 'user', user: me.user, id: me.id };
  }
  return { status: me.kind };
}

async function run(): Promise<SessionCheck> {
  const startedAt = currentGeneration();
  const stale: SessionCheck = { status: 'stale' };
  const isStale = () => startedAt !== currentGeneration();

  let me = await readMe();
  if (isStale()) return stale;
  if (me.kind !== 'denied') return outcomeOf(me);

  let exchange = await exchangeSession();
  if (isStale()) return stale;

  if (exchange === 'inFlight') {
    const firstAnswerAt = Date.now();
    for (const delay of IN_FLIGHT_DELAYS_MS) {
      if (Date.now() - firstAnswerAt >= IN_FLIGHT_WINDOW_MS) break;
      await sleep(delay);
      if (isStale()) return stale;
      /*
       * Read before EVERY retry and stop on a 200: a parallel tab may have stored a session
       * meanwhile, and an exchange retried with the spent token would turn into reuse once the 30 s
       * pass and revoke that session.
       */
      me = await readMe();
      if (isStale()) return stale;
      if (me.kind !== 'denied') return outcomeOf(me);
      exchange = await exchangeSession();
      if (isStale()) return stale;
      if (exchange !== 'inFlight') break;
    }
  }

  switch (exchange) {
    case 'serverOlder':
      // Once per tab: a second pass over the same refusal is just a refusal.
      return reloadForOlderServer() ? { status: 'serverOlder' } : { status: 'signedOut' };
    case 'maintenance':
    case 'unavailable':
    case 'failed':
      return { status: exchange };
    default:
      // The exchange made a session (`created`) or said there is none to make. Either way one more
      // look at `/auth/me` decides: after any 401 of the exchange another tab may have succeeded.
      me = await readMe();
      if (isStale()) return stale;
      return me.kind === 'denied' ? { status: 'signedOut' } : outcomeOf(me);
  }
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

/** For tests: no sequence left running from the previous test. */
export function __resetSessionCheckForTests(): void {
  running = null;
}
