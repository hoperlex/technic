import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import {
  checkSession,
  isMaintenanceModeActive,
  startSession,
  __resetMaintenanceModeForTests,
} from '@shared/api';
import { useAuth } from '@entities/session';
import { apiError, json, mockHttp, noContent, type RouteHandler } from './http';
import { renderWithSession } from './render';
import { authUser } from './factories/auth';
import { noSession, refreshInFlight, unauthorized } from './session-routes';

/**
 * How a tab learns about its session (ADR 0261, decision 9): `/auth/me`; on a 401 one exchange of the
 * refresh cookie (`POST /auth/session`); then `/auth/me` again.
 *
 * The sequence is also the re-check of any 401 in the middle of work, so what is pinned here is the
 * one place both callers share. The exchange's own answers decide everything after the first
 * 401: 204 made a session, `no_session` says there is nothing to swap, `refresh_in_flight` says
 * another tab is rotating the same token right now, and anything else is a plain refusal.
 */

const USER = authUser({ id: 'user-a', email: 'a@example.test' });

/** The calls of the sequence in the order they were sent: «GET /auth/me», «POST /auth/session». */
const route = (call: { method: string; path: string }) => `${call.method} ${call.path}`;

/** `/auth/me` answers 401 until `ready()` says a session exists, then the account. */
function meAfter(ready: () => boolean): RouteHandler {
  return () => (ready() ? json(USER) : unauthorized());
}

afterEach(() => {
  vi.useRealTimers();
  __resetMaintenanceModeForTests();
});

describe('the exchange of a refresh cookie', () => {
  it('204 makes a session: the sequence ends with the account from the second /auth/me', async () => {
    let exchanged = false;
    const http = mockHttp({
      'GET /auth/me': meAfter(() => exchanged),
      'POST /auth/session': () => {
        exchanged = true;
        return noContent();
      },
    });

    const check = await checkSession();

    expect(check).toEqual({ status: 'user', user: USER, id: USER.id });
    expect(http.calls.map(route)).toEqual(['GET /auth/me', 'POST /auth/session', 'GET /auth/me']);
  });

  it('a signed-in browser needs no exchange: /auth/me alone', async () => {
    const http = mockHttp({ 'GET /auth/me': () => json(USER) });

    expect(await checkSession()).toMatchObject({ status: 'user', id: USER.id });
    expect(http.calls.map(route)).toEqual(['GET /auth/me']);
  });

  it('the tab bootstraps into the portal through the exchange', async () => {
    let exchanged = false;
    mockHttp({
      'GET /auth/me': meAfter(() => exchanged),
      'POST /auth/session': () => {
        exchanged = true;
        return noContent();
      },
    });
    function Who() {
      const { user, status } = useAuth();
      return <div>{status === 'authenticated' ? user!.email : `сессия: ${status}`}</div>;
    }

    renderWithSession(<Who />);

    expect(await screen.findByText('a@example.test')).toBeTruthy();
  });

  it('no_session: nothing to exchange, signed out — after one more look at /auth/me', async () => {
    const http = mockHttp({ 'GET /auth/me': unauthorized, 'POST /auth/session': noSession });

    expect(await checkSession()).toEqual({ status: 'signedOut' });
    // The re-read after ANY 401 of the exchange: another tab may have signed in meanwhile.
    expect(http.calls.map(route)).toEqual(['GET /auth/me', 'POST /auth/session', 'GET /auth/me']);
  });

  it('a refused token (any other 401) is re-read once too, and a session made meanwhile wins', async () => {
    let otherTabSignedIn = false;
    const http = mockHttp({
      'GET /auth/me': meAfter(() => otherTabSignedIn),
      'POST /auth/session': () => {
        // The exchange is refused, but a parallel tab stored a session in the same moment.
        otherTabSignedIn = true;
        return unauthorized();
      },
    });

    expect(await checkSession()).toMatchObject({ status: 'user', id: USER.id });
    expect(http.countOf('POST /auth/session')).toBe(1);
  });

  it.each([
    [403, 'origin_mismatch'],
    [403, 'cross_site_refused'],
    [400, 'bad_request'],
  ])(
    'a refusal that repeating cannot change (%i %s) ends it: signed out, not «no verdict»',
    async (status, code) => {
      const http = mockHttp({
        'GET /auth/me': unauthorized,
        'POST /auth/session': () => apiError(status, { code, message: 'Отказ' }),
      });

      expect(await checkSession()).toEqual({ status: 'signedOut' });
      // After one more look at /auth/me, like after any 401 of the exchange.
      expect(http.calls.map(route)).toEqual(['GET /auth/me', 'POST /auth/session', 'GET /auth/me']);
    },
  );

  it('a 500 of the exchange is a bug and no verdict: nothing is ended, nothing is waited for', async () => {
    mockHttp({
      'GET /auth/me': unauthorized,
      'POST /auth/session': () => apiError(500, { code: 'error', message: 'сбой' }),
    });

    expect(await checkSession()).toEqual({ status: 'failed' });
  });

  it('every request of the sequence is background: the portal looking after its own session', async () => {
    let exchanged = false;
    const http = mockHttp({
      'GET /auth/me': meAfter(() => exchanged),
      'POST /auth/session': () => {
        exchanged = true;
        return noContent();
      },
    });

    await checkSession();

    expect(http.calls.map((c) => c.headers.get('X-Background'))).toEqual(['1', '1', '1']);
  });

  it('a server that cannot answer is not a verdict: the exchange failing keeps the tab waiting', async () => {
    mockHttp({
      'GET /auth/me': unauthorized,
      'POST /auth/session': () => apiError(503, { code: 'db_unavailable', message: 'нет базы' }),
    });

    expect(await checkSession()).toEqual({ status: 'unavailable' });
  });

  it('the rate limit of the session routes (429) is no verdict either', async () => {
    mockHttp({
      'GET /auth/me': unauthorized,
      'POST /auth/session': () => apiError(429, { code: 'rate_limited', message: 'Слишком часто' }),
    });

    // An office behind one address reloads all its tabs after a deploy and hits the limit; that
    // says nothing about the session, so it neither ends it nor shows the login form.
    expect(await checkSession()).toEqual({ status: 'unavailable' });
  });

  it('a tab refused by the rate limit waits and then gets in, without showing the login form', async () => {
    let exchanges = 0;
    let exchanged = false;
    mockHttp({
      'GET /auth/me': meAfter(() => exchanged),
      'POST /auth/session': () => {
        if (++exchanges === 1) {
          return apiError(429, { code: 'rate_limited', message: 'Слишком часто' });
        }
        exchanged = true;
        return noContent();
      },
    });
    function Who() {
      const { user, status } = useAuth();
      return <div>{status === 'authenticated' ? user!.email : `сессия: ${status}`}</div>;
    }

    renderWithSession(<Who />);

    // The first retry comes a second after the refusal (the bootstrap's own backoff, ADR 0233).
    expect(await screen.findByText('a@example.test', {}, { timeout: 3_000 })).toBeTruthy();
    expect(screen.queryByText('сессия: unauthenticated')).toBeNull();
    expect(exchanges).toBe(2);
  });

  it('no answer at all from /auth/me is unavailable, not signed out', async () => {
    mockHttp({
      'GET /auth/me': () => {
        throw new TypeError('Failed to fetch');
      },
    });

    expect(await checkSession()).toEqual({ status: 'unavailable' });
  });

  it('the maintenance gate is told apart from an unreachable server and enters the mode', async () => {
    mockHttp({
      'GET /auth/me': () =>
        apiError(503, { code: 'maintenance_mode', message: 'Портал закрыт на технические работы' }),
    });

    expect(await checkSession()).toEqual({ status: 'maintenance' });
    expect(isMaintenanceModeActive()).toBe(true);
  });

  it('callers that ask while it runs share one sequence', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const http = mockHttp({
      'GET /auth/me': async () => {
        await held;
        return json(USER);
      },
    });

    const first = checkSession();
    const second = checkSession();
    release();

    expect(await first).toMatchObject({ status: 'user' });
    expect(await second).toMatchObject({ status: 'user' });
    // Several requests meeting a 401 together must not exchange one refresh token in parallel.
    expect(http.countOf('GET /auth/me')).toBe(1);
  });
});

describe('another tab is rotating the same refresh token (refresh_in_flight)', () => {
  /** Fake clock for the sleeps only: the mock network answers in microtasks. */
  const useClock = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  /** Let the awaited requests of the sequence run to the next sleep. */
  const settle = () => vi.advanceTimersByTimeAsync(0);

  it('backs off 1, 2, 4 s and reads /auth/me BEFORE every retry', async () => {
    useClock();
    let attempts = 0;
    const http = mockHttp({
      'GET /auth/me': meAfter(() => attempts >= 3),
      'POST /auth/session': () => {
        attempts += 1;
        return attempts < 3 ? refreshInFlight() : noContent();
      },
    });

    const pending = checkSession();
    await settle();
    expect(http.calls.map(route)).toEqual(['GET /auth/me', 'POST /auth/session']);

    // Nothing moves before the first pause is over.
    await vi.advanceTimersByTimeAsync(999);
    expect(http.countOf('POST /auth/session')).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(http.calls.slice(2).map(route)).toEqual(['GET /auth/me', 'POST /auth/session']);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(http.calls.slice(4).map(route)).toEqual([
      'GET /auth/me',
      'POST /auth/session',
      'GET /auth/me',
    ]);

    expect(await pending).toMatchObject({ status: 'user', id: USER.id });
    // The re-read stands before each exchange attempt: me, exchange, then (me, exchange) twice.
    expect(http.calls.map(route)).toEqual([
      'GET /auth/me',
      'POST /auth/session',
      'GET /auth/me',
      'POST /auth/session',
      'GET /auth/me',
      'POST /auth/session',
      'GET /auth/me',
    ]);
  });

  it('stops on a 200 of the re-read: the parallel tab stored a session, the spent token is not replayed', async () => {
    useClock();
    let siblingDone = false;
    const http = mockHttp({
      'GET /auth/me': meAfter(() => siblingDone),
      'POST /auth/session': refreshInFlight,
    });

    const pending = checkSession();
    await settle();
    expect(http.countOf('POST /auth/session')).toBe(1);

    siblingDone = true;
    await vi.advanceTimersByTimeAsync(1_000);

    expect(await pending).toMatchObject({ status: 'user', id: USER.id });
    // A second exchange with the spent token would turn into reuse after 30 s and revoke the
    // winner's session.
    expect(http.countOf('POST /auth/session')).toBe(1);
  });

  it('gives up at the edge of the 30 s window: no exchange goes out after it, one last /auth/me ends it', async () => {
    useClock();
    const start = Date.now();
    const exchangedAt: number[] = [];
    const http = mockHttp({
      'GET /auth/me': unauthorized,
      'POST /auth/session': () => {
        exchangedAt.push(Date.now() - start);
        return refreshInFlight();
      },
    });

    const pending = checkSession();
    await settle();
    await vi.advanceTimersByTimeAsync(30_000);

    expect(await pending).toEqual({ status: 'signedOut' });
    // The first attempt and one after each of the pauses of 1, 2, 4 and 8 s. The pause of 15 s ends
    // at 30 s, where an exchange would be a replay of a spent token that the server answers by
    // revoking the family — so it is not sent.
    expect(exchangedAt).toEqual([0, 1_000, 3_000, 7_000, 15_000]);
    // The very first look, one before each retry, and the last one before the end.
    expect(http.countOf('GET /auth/me')).toBe(6);
  });

  it('leaves the loop when the session changes meanwhile', async () => {
    useClock();
    const http = mockHttp({ 'GET /auth/me': unauthorized, 'POST /auth/session': refreshInFlight });

    const pending = checkSession();
    await settle();
    // A sign-in in the middle of the pause: whatever the sequence found would be about the previous
    // session.
    startSession('user-b');
    await vi.advanceTimersByTimeAsync(1_000);

    expect(await pending).toEqual({ status: 'stale' });
    expect(http.countOf('POST /auth/session')).toBe(1);
  });
});
