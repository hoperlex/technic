/**
 * The tab's session: whose it is, which one it is, and who is told when it ends.
 *
 * The tab holds no credential. The session is an httpOnly cookie that script cannot read (ADR
 * 0261), so what lives here is only what the transport needs to judge an answer: the number of the
 * session and the id of the account it belongs to.
 *
 * Everything else here answers one problem: a request cannot be cancelled. An answer can come back
 * when the session it was made for no longer exists — the person has signed out and somebody else
 * has signed in. Such an answer must neither be applied nor declare the session over: in the second
 * case it would throw out the new user. So a session has a number, and every outcome that could
 * change the tab's state is compared with it first.
 */
import { PORTAL_CSRF_COOKIE_NAMES } from './portalSession';

let generation = 0;
/**
 * The account the tab was told it is. The transport compares it with what `/auth/me` answers after
 * a refusal: the same account means the session was only replaced under the tab (another tab
 * changed the password, an exchange ran), another account means somebody else signed in meanwhile.
 */
let accountId: string | null = null;
const expiredHandlers = new Set<() => void>();
const userHandlers = new Set<(user: unknown) => void>();
const noAccessHandlers = new Set<() => void>();
/**
 * Why the last session of the tab ended, when the person should go somewhere else than the login
 * form. Read by the route guard (`ProtectedRoute`) in the render that follows the end: a session
 * that ends while the route is a protected one is sent to sign in, and for the su10 session that
 * lost its role the login form is the wrong place — it leads back to su10 and the same refusal.
 */
let endedForNoAccessFlag = false;

/** The number of the current session; asked before a request so that its answer can be compared. */
export function currentGeneration(): number {
  return generation;
}

/** The account the tab holds, `null` while signed out or not yet bootstrapped. */
export function currentUserId(): string | null {
  return accountId;
}

/**
 * Sign-in: a new session begins. Kept apart from `rememberUser` on purpose, because only a sign-in
 * changes the number: otherwise a re-check still running for the previous person would count as
 * the new one's.
 */
export function startSession(userId: string): void {
  generation += 1;
  accountId = userId;
  endedForNoAccessFlag = false;
}

/**
 * The account the tab shows has changed without a new session (the bootstrap found one, the account
 * was re-read). `AuthProvider` calls it from the single place that hands the account to React, so
 * the transport never judges an answer against an account the screen no longer shows.
 */
export function rememberUser(userId: string | null): void {
  accountId = userId;
  if (userId !== null) endedForNoAccessFlag = false;
}

/**
 * End of the session: the account is forgotten and the re-check in flight is devalued. Subscribers
 * are NOT told — whoever listens for the end calls `clear()` in its handler, and a notifying
 * `clear()` would close the call into a ring.
 */
export function clear(): void {
  generation += 1;
  accountId = null;
}

/**
 * Declare the session over if it is still the one the request belonged to. Returns whether it did:
 * `false` means the session changed while the request was in flight and there is nothing to tell.
 */
export function expireIfCurrent(expected: number): boolean {
  if (expected !== generation) return false;
  accountId = null;
  for (const handler of expiredHandlers) handler();
  return true;
}

/**
 * The su10 session lost its access role (403 `no_access`): the server has revoked it, so for the tab
 * this is an end too, but the person goes to a page that explains what to ask for, not to the login
 * form. Same guard as `expireIfCurrent`: an answer that belongs to another session is not ours.
 */
export function endForNoAccess(expected: number): boolean {
  if (expected !== generation) return false;
  accountId = null;
  endedForNoAccessFlag = true;
  for (const handler of noAccessHandlers) handler();
  return true;
}

/** The session of the tab has just ended for lack of access (403 `no_access`): see above. */
export function endedForNoAccess(): boolean {
  return endedForNoAccessFlag;
}

/** Subscribe to the loss of access; returns the unsubscribe function. */
export function onNoAccess(handler: () => void): () => void {
  noAccessHandlers.add(handler);
  return () => noAccessHandlers.delete(handler);
}

/** Subscribe to the end of the session; returns the unsubscribe function. */
export function onExpired(handler: () => void): () => void {
  expiredHandlers.add(handler);
  return () => expiredHandlers.delete(handler);
}

/**
 * Subscribe to the account the transport re-read in the middle of work; returns the unsubscribe
 * function. The server computes permissions (ADR 0106) and rights change under an open tab, so the
 * account has to reach the screen without a reload: a re-check after a 401, the recovery of a lost
 * CSRF cookie and the `X-Auth-Changed` signal all end in `/auth/me`, and its answer is published here.
 *
 * A subscription, not a return value, for the same reason `onExpired` is one: the re-read happens
 * in the middle of someone else's request, and handing the account back through every caller would
 * make each of them responsible for passing it on — one that forgot would silently leave the
 * interface with the old rights. A subscription also gets the session check for free: a re-read
 * that came back to another session never reaches subscribers (`publishUser`).
 *
 * The user is `unknown`: `shared` does not know the portal's rules and the transport passes the
 * body untouched to whoever knows its shape.
 */
export function onRefreshedUser(handler: (user: unknown) => void): () => void {
  userHandlers.add(handler);
  return () => userHandlers.delete(handler);
}

/** Tell subscribers about a re-read account, unless the session changed since it was asked for. */
export function publishUser(user: unknown, expectedGeneration: number): boolean {
  if (expectedGeneration !== generation) return false;
  for (const handler of userHandlers) handler(user);
  return true;
}

/** What a re-read of the account came to; see {@link adoptUser}. */
export type AdoptVerdict =
  /** The same account, the same session: its rights have been published to the screen. */
  | 'alive'
  /** Another account holds the browser: the page is reloading. */
  | 'switched'
  /** The session changed meanwhile: the answer belongs to another one and is dropped. */
  | 'inconclusive';

/**
 * Apply an account that `/auth/me` reported to the tab that asked for it. The one place that reads
 * such an answer, for the re-check of a 401, the recovery of a lost CSRF cookie, the rights-changed
 * signal and the look at a returned tab alike: they must not read the same answer differently.
 *
 * Another account found with the session number unchanged is NOT an end of the session: cookies are
 * shared by every tab, somebody has signed in as another person in one of them, and the cure is to
 * start over under that person.
 */
export function adoptUser(
  id: string,
  user: unknown,
  startedAt: number,
  expectedUser: string,
): AdoptVerdict {
  if (startedAt !== generation) return 'inconclusive';
  if (id !== expectedUser) {
    reloadForAccountSwitch();
    return 'switched';
  }
  // Rights may have changed while the cookie was being replaced: the account reaches the screen.
  publishUser(user, startedAt);
  return 'alive';
}

/** The only thing the transport reads from an account: its id, to tell «the same person» from «another». */
export function userIdOf(user: unknown): string | null {
  if (typeof user !== 'object' || user === null) return null;
  const id = (user as { id?: unknown }).id;
  return typeof id === 'string' && id !== '' ? id : null;
}

/**
 * The echo value for `X-CSRF-Token`, read from the cookie at the moment of sending and never kept:
 * the server re-issues the cookie on `/auth/me` and on a password change, so a copy would go stale
 * the first time another tab did either. The portal does not know whether it runs in production
 * (`__Host-` prefix) or on the stand, and the two names never coexist, so both are tried.
 */
export function readCsrfToken(): string | null {
  const parts = document.cookie.split('; ');
  for (const name of PORTAL_CSRF_COOKIE_NAMES) {
    const prefix = `${name}=`;
    const found = parts.find((part) => part.startsWith(prefix) && part.length > prefix.length);
    if (found) return found.slice(prefix.length);
  }
  return null;
}

const SERVER_OLDER_FLAG = 'technic.server-older-reload';
const ACCOUNT_SWITCH_KEY = 'technic.account-switch-reload';
/** A reload that would follow another within this long is a loop, not a second account switch. */
const ACCOUNT_SWITCH_LOOP_MS = 10_000;

/**
 * Take the right to reload, kept in `sessionStorage` (it survives a reload of the tab): `refuses`
 * is told what the previous reload stored under `key`, and `mark` is stored for the next one. The
 * guard exists only against a loop that a server defect would cause; when the storage cannot be
 * read or written there is no guard, and the reload goes ahead — a switch of accounts or a rollback
 * that is never answered is the worse outcome.
 */
function claimReload(
  key: string,
  refuses: (stored: string | null) => boolean,
  mark: string,
): boolean {
  try {
    if (refuses(sessionStorage.getItem(key))) return false;
    sessionStorage.setItem(key, mark);
  } catch {
    /* no storage, no guard */
  }
  return true;
}

/**
 * How long a tab may wait, at most, before the reload of `reloadForOlderServer`. Every tab of the
 * browser finds the old server in the same second, and each reload ends in the OLD client's
 * `/auth/refresh` with the one refresh cookie the tabs share. The old server has no grace window
 * for a token replaced a moment ago: the second tab to present it is read as a replay of a stolen
 * one, and the whole family of the session is revoked — everyone signed out. A random pause spreads
 * the tabs so that each reads the cookie jar after the previous one has stored its successor.
 */
const SERVER_OLDER_JITTER_MS = 10_000;

/**
 * The address the tab was on when the old server was found, while its reload is pending: the page is
 * going away and everything in it must keep still until then.
 */
let olderServerHref: string | null = null;

/**
 * The server is older than this client (a rollback of stage 1 while tabs run the new client): it
 * reads only `Authorization`, so every request is a 401 and the exchange answers 404. The one cure
 * is to reload and fetch the old client, after a random pause (see above). Returns whether a reload
 * is on its way.
 *
 * Once per tab, and the guard is set BEFORE the pause: if the reload comes back to the same refusal,
 * a second one would loop forever. During the pause every later caller is answered `true` — the
 * same refusal met again is no reason to give up the reload, and every session check keeps
 * reporting `serverOlder` instead of `signedOut`, so nothing ends the session or sends the person
 * to the login form, where the old client would ask for a password its refresh cookie makes
 * needless. The reload goes to the address captured here, not to wherever the tab is by then.
 */
export function reloadForOlderServer(): boolean {
  if (olderServerHref !== null) return true;
  if (!claimReload(SERVER_OLDER_FLAG, (stored) => stored !== null, '1')) return false;
  const href = (olderServerHref = window.location.href);
  setTimeout(() => window.location.replace(href), Math.random() * SERVER_OLDER_JITTER_MS);
  return true;
}

/**
 * The server answered as a current one, so a later rollback may reload again. Without this the flag
 * of an earlier episode would stay for the whole life of the tab and disarm the next rollback.
 */
export function clearOlderServerGuard(): void {
  try {
    sessionStorage.removeItem(SERVER_OLDER_FLAG);
  } catch {
    /* nothing to clear if the storage is unavailable */
  }
}

/**
 * Another account than the tab shows holds the browser: somebody signed in in this browser, and
 * cookies are shared by every tab. The tab cannot tell what is open in it that belongs to the
 * previous account, so it starts over. Returns whether a reload was started.
 *
 * A tab out of sight is not reloaded now but when it comes back, whoever found the other account
 * (an announcement, a re-check, the refusal of a request): nobody is looking at it, and the reload
 * would throw away a draft that its owner may still return to save. Meanwhile the server's check of
 * `X-Expected-User` refuses everything it sends, so nothing is written as the other account.
 *
 * After the reload the tab asks for its account anew and nothing is left to disagree with — unless
 * something keeps answering with the wrong account, and then every reload would meet the same
 * mismatch. So a second reload within ten seconds is refused: the callers that have a refusal in
 * hand throw it, and a tab with nobody to tell keeps getting `account_mismatch` from the server on
 * every request, which the transport throws like any refusal.
 */
export function reloadForAccountSwitch(): boolean {
  if (document.visibilityState === 'hidden') {
    // The same function is added at most once, however many callers find the other account.
    document.addEventListener('visibilitychange', resumeAccountSwitch);
    return false;
  }
  const now = Date.now();
  const tooSoon = (stored: string | null) => {
    const age = now - Number(stored);
    return age >= 0 && age < ACCOUNT_SWITCH_LOOP_MS;
  };
  if (!claimReload(ACCOUNT_SWITCH_KEY, tooSoon, String(now))) return false;
  window.location.reload();
  return true;
}

/** The tab has changed its visibility: ask again, which defers once more if it is still hidden. */
function resumeAccountSwitch(): void {
  document.removeEventListener('visibilitychange', resumeAccountSwitch);
  reloadForAccountSwitch();
}

/** For tests: back to the state «nobody has signed in on this tab». */
export function __resetSessionForTests(): void {
  generation = 0;
  accountId = null;
  olderServerHref = null;
  document.removeEventListener('visibilitychange', resumeAccountSwitch);
  expiredHandlers.clear();
  userHandlers.clear();
  noAccessHandlers.clear();
  endedForNoAccessFlag = false;
}
