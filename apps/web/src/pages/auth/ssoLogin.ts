import { useEffect, useState } from 'react';
import type { SsoConfigDto } from '@technic/contracts';
import { apiFetch } from '@shared/api';
import {
  foreignReferrerOrigin,
  hasSsoMarker,
  readSsoStorage,
  SSO_REDIRECT_STAMP_KEY,
  SSO_SUPPRESS_ONCE_KEY,
  ssoSession,
  writeSsoStorage,
} from '@entities/session';

/**
 * The login page's half of the su10 sign-in: what the server says about it, and the rule that sends
 * `/login` straight there (plan `docs/sso-integration-plan.md`, D3, A13, §6 «Web»). Lazy, with the
 * login page's su10 head: the entry chunk holds only the question «might this visit leave for su10
 * at all», answered from the marker and the referrer, and a spinner for that case.
 *
 * The automatic redirect is the dangerous part: a wrong decision is a loop between the portal and
 * su10 that the person cannot leave. Each guard in `readSsoEntry` exists for one loop that was
 * thought through.
 */

const REDIRECT_COOLDOWN_MS = 60_000;

/**
 * What the server says about su10: the same for everyone, changing only with the server's
 * configuration, so it is asked once per document (a failed answer is not kept). A failure means
 * «su10 is off» for the screen: the form and the password are always there, and a button that may
 * lead nowhere is worse than no button.
 */
let loaded: SsoConfigDto | null = null;
let inFlight: Promise<SsoConfigDto | null> | null = null;

function load(): Promise<SsoConfigDto | null> {
  if (loaded) return Promise.resolve(loaded);
  inFlight ??= apiFetch<SsoConfigDto>('/auth/sso', { noRecheck: true })
    .then((config) => {
      loaded = config;
      return config;
    })
    .catch(() => null)
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}

export interface SsoConfigState {
  /** `null` while pending, and after a failure. */
  config: SsoConfigDto | null;
  pending: boolean;
}

/** `active` is false for a screen that needs the answer only sometimes (an su10 session's profile). */
export function useSsoConfig(active = true): SsoConfigState {
  const [state, setState] = useState<SsoConfigState>({
    config: loaded,
    pending: active && loaded === null,
  });
  useEffect(() => {
    if (!active || loaded) return;
    let cancelled = false;
    void load().then((config) => {
      if (!cancelled) setState({ config, pending: false });
    });
    return () => {
      cancelled = true;
    };
  }, [active]);
  return state;
}

export interface SsoEntry {
  /** A reason NOT to leave for su10 on its own, whatever the server says about su10. */
  blocked: boolean;
  /** The origin of a foreign referrer, to be compared with the server's list of entry origins. */
  referrerOrigin: string | null;
  marker: boolean;
}

function navigationType(): string | undefined {
  try {
    const [entry] = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
    return entry?.type;
  } catch {
    return undefined;
  }
}

/**
 * The browser-side half of the automatic-redirect decision, read once when the login page's head
 * mounts. The server-side half — su10 is on, the referrer's origin is in `entryOrigins` — joins it
 * when the configuration arrives.
 *
 * Blocked when:
 * - `?sso_error=` — su10 has just refused or failed; going back would be a loop;
 * - `?password=1` — the stable address of the form, to which «Войти по паролю портала» leads;
 * - a back/forward navigation — Back from su10's page (which asked for a password) must show the form;
 * - this tab left for su10 less than a minute ago — whatever sent it back, it will not be sent again;
 * - the waiver of the person's own sign-out is set (`leaveThroughEndSession`);
 * - su10 is known to be unavailable right now.
 */
export function readSsoEntry(search: string, ssoUnavailable: boolean): SsoEntry {
  const params = new URLSearchParams(search);
  const stamp = Number(readSsoStorage(ssoSession, SSO_REDIRECT_STAMP_KEY));
  const age = Date.now() - stamp;
  const blocked =
    params.has('sso_error') ||
    params.get('password') === '1' ||
    navigationType() === 'back_forward' ||
    (stamp > 0 && age >= 0 && age < REDIRECT_COOLDOWN_MS) ||
    readSsoStorage(ssoSession, SSO_SUPPRESS_ONCE_KEY) !== null ||
    ssoUnavailable;
  return { blocked, referrerOrigin: foreignReferrerOrigin(), marker: hasSsoMarker() };
}

/** The login page has shown itself once since the sign-out: the waiver is used up. */
export function spendSsoSuppressOnce(): void {
  try {
    sessionStorage.removeItem(SSO_SUPPRESS_ONCE_KEY);
  } catch {
    /* nothing to drop */
  }
}

/**
 * Leave for su10. `location.assign`, not `replace`: Back from su10's page must always find a
 * `/login` entry to return to. The stamp is written only for the automatic departure — a click is
 * the person's own decision and needs no brake.
 */
export function enterThroughSso(loginPath: string, returnUrl: string, automatic: boolean): void {
  if (automatic) writeSsoStorage(ssoSession, SSO_REDIRECT_STAMP_KEY, String(Date.now()));
  window.location.assign(`${loginPath}?returnUrl=${encodeURIComponent(returnUrl)}`);
}

/** For tests: the next screen asks the server again. */
export function __resetSsoConfigForTests(): void {
  loaded = null;
  inFlight = null;
}
