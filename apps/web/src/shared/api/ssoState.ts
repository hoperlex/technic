/**
 * Two states of an su10 session that the transport sets when an answer says so and the screen
 * reacts to (plan `docs/sso-integration-plan.md`, §6 «Web»). They live outside React for the reason
 * the maintenance flag does: the refusal arrives at whichever request happened to be in flight, and
 * the one who must know is the screen, not the caller.
 *
 * - **Unavailable** — 503 `sso_unavailable`: Keycloak has been unreachable for longer than the
 *   server tolerates. The session is not ended and nothing is retried; the person is offered the
 *   password sign-in, which does not depend on Keycloak.
 * - **Idle** — 401 `idle`: the server refused a BACKGROUND request because nobody has used the tab
 *   for a while (an abandoned tab must not keep the su10 session alive). Nothing is revoked, so
 *   this must never end the session: polling is paused until the first user action instead.
 */

let unavailable = false;
const unavailableListeners = new Set<() => void>();

export function isSsoUnavailable(): boolean {
  return unavailable;
}

export function setSsoUnavailable(next: boolean): void {
  if (unavailable === next) return;
  unavailable = next;
  for (const listener of unavailableListeners) listener();
}

export function subscribeSsoUnavailable(listener: () => void): () => void {
  unavailableListeners.add(listener);
  return () => unavailableListeners.delete(listener);
}

/**
 * What counts as «the first user action». A scroll or a pointer move is not one: a tab on a wall
 * display produces both with nobody there. The listeners are capturing so that a handler stopping
 * propagation cannot hide the action.
 */
const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'touchstart'] as const;

let idle = false;

function resumeAfterAction(): void {
  idle = false;
  for (const name of ACTIVITY_EVENTS) document.removeEventListener(name, resumeAfterAction, true);
}

/** Background requests are not sent while this is true; it clears itself on the first action. */
export function isIdlePaused(): boolean {
  return idle;
}

export function pauseForIdle(): void {
  if (idle) return;
  idle = true;
  for (const name of ACTIVITY_EVENTS) document.addEventListener(name, resumeAfterAction, true);
}

/** For tests: nothing left paused or flagged from the previous test. */
export function __resetSsoStateForTests(): void {
  resumeAfterAction();
  unavailable = false;
  unavailableListeners.clear();
}
