import { describe, expect, it } from 'vitest';
import { waitFor } from '@testing-library/react';
import { json, mockHttp } from './http';
import {
  __resetSessionForTests,
  apiFetch,
  clear as clearSession,
  currentGeneration,
  onExpired,
  onRefreshedUser,
  startSession,
} from '../src/shared/api';
import { authUser } from './factories/auth';
import { noSession, unauthorized } from './session-routes';

/**
 * The race the session number exists for.
 *
 * A request that met a 401 starts the session check (`/auth/me`, the exchange, `/auth/me`), and that
 * cannot be cancelled: the request is already on its way. While it hangs the person may sign out and
 * somebody else may sit down and sign in. The answer of the first comes back later — and without the
 * comparison of the session number it does one of two things: declares over the session of the NEW
 * user, or repeats the old request and hands its answer to a person it was not made for. On a shared
 * workplace both look like «the portal signed itself out», and the cause is sought in server logs.
 *
 * The tests of sequential scenarios (`flow-session-switch`, `flow-session-expired-switch`) do not
 * catch it: there the answers come in the order they were sent.
 */

const USER_A = authUser({ id: 'user-a', email: 'a@example.test' });

/** A promise held until the test lets it go: the answer that must come back after the sign-in. */
function held() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe('a session check in flight and a change of session', () => {
  it('the refusal of a stale check does not throw out the new user', async () => {
    const meHeld = held();
    const http = mockHttp({
      'GET /objects': unauthorized,
      'GET /auth/me': async () => {
        await meHeld.promise;
        // By the time the answer comes, the first person's cookie is dead.
        return unauthorized();
      },
      'POST /auth/session': noSession,
    });

    startSession(USER_A.id);
    let expiredCalls = 0;
    const unsubscribe = onExpired(() => {
      expiredCalls += 1;
    });

    // The first user's request: it gets a 401 and waits for the check.
    const pending = apiFetch('/objects').catch(() => 'failed');
    // The check has to be STARTED in the session of the first user — otherwise the test would check
    // an ordinary check of the second one.
    await waitFor(() => expect(http.countOf('GET /auth/me')).toBe(1));

    // The second person sits down: sign-out and sign-in while the check of the first still hangs.
    clearSession();
    startSession('user-b');
    const generationOfB = currentGeneration();

    meHeld.release();
    await pending;

    expect(expiredCalls).toBe(0);
    expect(currentGeneration()).toBe(generationOfB);
    // A stale check goes no further: no exchange for the session that no longer exists.
    expect(http.countOf('POST /auth/session')).toBe(0);
    unsubscribe();
  });

  it('the account of a stale check is neither repeated for nor published to the new user', async () => {
    const meHeld = held();
    let objectCalls = 0;
    const http = mockHttp({
      'GET /objects': () => {
        objectCalls += 1;
        return unauthorized();
      },
      'GET /auth/me': async () => {
        await meHeld.promise;
        // The check succeeds — but for a session that is already gone.
        return json(USER_A);
      },
    });

    startSession(USER_A.id);
    const seen: unknown[] = [];
    const unsubscribe = onRefreshedUser((user) => seen.push(user));
    const pending = apiFetch('/objects').catch(() => 'failed');
    await waitFor(() => expect(http.countOf('GET /auth/me')).toBe(1));

    clearSession();
    startSession('user-b');

    meHeld.release();
    await pending;

    // The request is not repeated with the second person's cookie, and the first one's account does
    // not reach the screen: the new user would be shown the rights of the previous one.
    expect(objectCalls).toBe(1);
    expect(seen).toEqual([]);
    unsubscribe();
  });

  it('in its own session the check repeats the request once, as usual', async () => {
    __resetSessionForTests();

    let attempt = 0;
    const http = mockHttp({
      // The first attempt is a 401; after the check the same request goes through.
      'GET /objects': () => {
        attempt += 1;
        return attempt === 1
          ? unauthorized()
          : json({ items: [], total: 0, page: 1, pageSize: 100 });
      },
      'GET /auth/me': () => json(USER_A),
    });

    startSession(USER_A.id);
    await apiFetch('/objects');

    expect(attempt).toBe(2);
    expect(http.countOf('GET /auth/me')).toBe(1);
  });
});
