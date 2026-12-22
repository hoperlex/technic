/**
 * What the browser remembers about the su10 sign-in (plan `docs/sso-integration-plan.md`, decisions
 * D3 and A13, §6 «Web»). The rule that sends `/login` straight to su10 is NOT here: it is read only
 * on the login page and lives with it (`pages/auth/ssoLogin.ts`, lazy), because this module is in the
 * entry chunk, whose size is budgeted to the byte. What stays is what the session itself needs: set
 * and clear the marker, leave through su10's end-session page, and the storage primitives the login
 * page's rule is made of.
 *
 * Everything here is advice from the browser's storage and can be wrong or missing, so every access
 * is guarded: a private window or a blocked storage must never break the portal. A missing marker
 * only means the form is shown, which is always a safe answer.
 */

/** Set while the browser's last sign-in went through su10; the login page then goes there first. */
const MARKER_KEY = 'technic.signInVia';
const MARKER_VALUE = 'su10';

/**
 * The keys of the guards against a loop between the portal and su10, shared with the login page's
 * rule: when this tab last left for su10 on its own, and the waiver of the person's own sign-out.
 */
export const SSO_REDIRECT_STAMP_KEY = 'technic.ssoRedirectAt';
export const SSO_SUPPRESS_ONCE_KEY = 'technic.ssoSuppressOnce';

export type SsoStorageArea = () => Storage;
export const ssoLocal: SsoStorageArea = () => localStorage;
export const ssoSession: SsoStorageArea = () => sessionStorage;

export function readSsoStorage(area: SsoStorageArea, key: string): string | null {
  try {
    return area().getItem(key);
  } catch {
    return null;
  }
}
export function writeSsoStorage(area: SsoStorageArea, key: string, value: string): void {
  try {
    area().setItem(key, value);
  } catch {
    /* no storage: the advice is simply not kept */
  }
}

/** The browser signed in through su10: the next visit to `/login` goes there first. */
export function rememberSsoSignIn(): void {
  writeSsoStorage(ssoLocal, MARKER_KEY, MARKER_VALUE);
}

/** A password sign-in and «Выйти» both end the habit. */
export function forgetSsoSignIn(): void {
  try {
    localStorage.removeItem(MARKER_KEY);
  } catch {
    /* nothing to drop */
  }
}

export function hasSsoMarker(): boolean {
  return readSsoStorage(ssoLocal, MARKER_KEY) === MARKER_VALUE;
}

/**
 * Set by the person's own sign-out, just before the browser leaves for Keycloak's end-session page.
 * That page may send its origin as the referrer on the way back, and the referrer rule would bounce
 * the person straight into su10 again — undoing the sign-out they asked for. Kept in
 * `sessionStorage` (it survives the round trip through another origin in the same tab) and spent by
 * the next login page that reads it.
 */
let referrerSpent = false;
function suppressSsoEntryOnce(): void {
  writeSsoStorage(ssoSession, SSO_SUPPRESS_ONCE_KEY, '1');
  // The SPA keeps the first page's `document.referrer` for its whole life: after an own sign-out
  // that is no longer a reason to enter.
  referrerSpent = true;
}

/** The origin of a foreign referrer (a link from su10's vitrine), or `null`. */
export function foreignReferrerOrigin(): string | null {
  if (referrerSpent || !document.referrer) return null;
  try {
    const origin = new URL(document.referrer).origin;
    return origin === window.location.origin ? null : origin;
  } catch {
    return null;
  }
}

/** Leave for the end-session page of su10 that the server named; only a plain web address is followed. */
export function leaveThroughEndSession(url: string | undefined): boolean {
  if (!url || !/^https?:\/\//i.test(url)) return false;
  suppressSsoEntryOnce();
  window.location.assign(url);
  return true;
}

/** For tests: the in-memory part of the waiver. */
export function __resetSsoEntryForTests(): void {
  referrerSpent = false;
}
