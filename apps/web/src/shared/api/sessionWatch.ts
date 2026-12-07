/**
 * What keeps a tab honest about WHOSE session it is using (ADR 0261, decision 9).
 *
 * Every tab of a browser shares one session cookie and one CSRF cookie. A tab that shows account A
 * and does not know that another tab has signed in as B (or signed out) goes on sending every request
 * under B's cookie: it reads B's data under A's name, and writes as B. The server cannot tell the
 * two apart by cookie alone. So the tab learns of it two ways, and neither is optional:
 *
 * - **Announcements.** The tab that signs in, signs out or changes the password says so
 *   (`announceAccount`), and every other tab compares the account with its own at once. A
 *   `BroadcastChannel` carries it; a browser without one falls back to a `storage` event, which
 *   fires in every OTHER tab of the origin and so never echoes to the sender either.
 * - **A look at a tab that comes back.** An announcement can be missed — a tab frozen in the
 *   background, a sign-in made by an old login page that knows nothing of this channel, a cookie
 *   replaced by a path that announces nothing. When the tab becomes visible it asks `/auth/me`, at
 *   most once in thirty seconds, and settles the answer exactly like the re-check of a 401.
 *
 * What a mismatch means is decided once, in `session.ts`: reload, and the tab starts over under the
 * account the browser really holds.
 */
import { isMaintenanceModeActive } from './maintenance';
import {
  currentGeneration,
  currentUserId,
  expireIfCurrent,
  reloadForAccountSwitch,
} from './session';
import { checkSession, settleCheck } from './sessionCheck';

const CHANNEL_NAME = 'technic-session';
const STORAGE_KEY = 'technic.session-account';

/** At most one look per this long: a person switching windows all day must not poll the server. */
const LOOK_INTERVAL_MS = 30_000;

/**
 * One channel per tab, shared by the sender and the listener. Two instances of the same name in one
 * document DO hear each other, and a tab that hears its own announcement would end its own session
 * on its own sign-out.
 */
let channel: BroadcastChannel | null = null;

function sharedChannel(): BroadcastChannel | null {
  if (channel) return channel;
  if (typeof BroadcastChannel !== 'function') return null;
  try {
    channel = new BroadcastChannel(CHANNEL_NAME);
  } catch {
    channel = null;
  }
  return channel;
}

/**
 * Tell the other tabs which account this browser now holds: the id after a sign-in or a password
 * change, `null` after a sign-out.
 */
export function announceAccount(userId: string | null): void {
  const live = sharedChannel();
  if (live) {
    live.postMessage({ userId });
    return;
  }
  try {
    // The nonce makes every announcement a change: a `storage` event fires only for a new value, and
    // two sign-outs in a row carry the same account.
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ userId, nonce: Math.random() }));
  } catch {
    /* no storage, no channel: the look at a returned tab is what is left */
  }
}

/** The account of an announcement, or `undefined` when the message is not one (it is not ours to trust). */
function announcedUser(data: unknown): string | null | undefined {
  if (typeof data !== 'object' || data === null || !('userId' in data)) return undefined;
  const { userId } = data as { userId: unknown };
  if (userId === null) return null;
  return typeof userId === 'string' && userId !== '' ? userId : undefined;
}

function onAnnounced(userId: string | null): void {
  const mine = currentUserId();
  // A tab that holds no account has nothing to protect: the login form takes whoever signs in.
  if (mine === null) return;
  // A sign-out elsewhere has already revoked the session on the server; this tab ends it the way a
  // sign-out here would.
  if (userId === null) {
    expireIfCurrent(currentGeneration());
    return;
  }
  // The same account is a password change or a repeated sign-in: the cookies were replaced, which
  // costs the tab nothing — it reads them at send time.
  if (userId === mine) return;
  // A tab out of sight is reloaded when it comes back, not now: nobody is looking at it, and the
  // reload would throw away a draft that its owner may still return to save. Meanwhile the server's
  // check of `X-Expected-User` refuses everything it sends, so nothing is written as the other
  // account.
  if (document.visibilityState === 'hidden') switchedWhileHidden = true;
  else reloadForAccountSwitch();
}

let lastLookAt = 0;
let looking = false;
let switchedWhileHidden = false;

async function lookAtReturnedTab(): Promise<void> {
  if (document.visibilityState !== 'visible') return;
  if (switchedWhileHidden) {
    switchedWhileHidden = false;
    reloadForAccountSwitch();
    return;
  }
  const expected = currentUserId();
  if (expected === null || looking || isMaintenanceModeActive()) return;
  if (Date.now() - lastLookAt < LOOK_INTERVAL_MS) return;
  lastLookAt = Date.now();
  looking = true;
  const startedAt = currentGeneration();
  try {
    settleCheck(await checkSession(), startedAt, expected);
  } finally {
    looking = false;
  }
}

/**
 * Start listening; returns the stop function. Installed once by the provider of the session. The
 * clock of the look starts now: the bootstrap that has just run is the first look.
 */
export function watchSession(): () => void {
  lastLookAt = Date.now();
  const live = sharedChannel();
  const onMessage = (event: MessageEvent) => {
    const userId = announcedUser(event.data);
    if (userId !== undefined) onAnnounced(userId);
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key !== STORAGE_KEY || event.newValue === null) return;
    try {
      const userId = announcedUser(JSON.parse(event.newValue));
      if (userId !== undefined) onAnnounced(userId);
    } catch {
      /* not an announcement */
    }
  };
  const onVisibility = () => void lookAtReturnedTab().catch(() => undefined);

  if (live) live.addEventListener('message', onMessage);
  else window.addEventListener('storage', onStorage);
  document.addEventListener('visibilitychange', onVisibility);
  return () => {
    live?.removeEventListener('message', onMessage);
    window.removeEventListener('storage', onStorage);
    document.removeEventListener('visibilitychange', onVisibility);
  };
}

/** For tests: no channel, no throttle clock and no look left over from the previous test. */
export function __resetSessionWatchForTests(): void {
  channel?.close();
  channel = null;
  lastLookAt = 0;
  looking = false;
  switchedWhileHidden = false;
}
