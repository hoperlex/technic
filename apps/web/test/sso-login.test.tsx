import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { Navigate, Route, Routes } from 'react-router';
import { SSO_LOGIN_ERRORS, SSO_LOGIN_PATH } from '@technic/contracts';
import { setSsoUnavailable } from '@shared/api';
import { mockHttp } from './http';
import { renderWithSession } from './render';
import { pageAssign, signedOutRoutes, ssoRoute, stubPageReload } from './session-routes';
import { LoginPage } from '../src/pages/auth';

/**
 * The login page of the su10 sign-in (plan `docs/sso-integration-plan.md`, D2, D3, A13, §6 «Web»):
 * the button above the form, and the automatic departure for su10 that must never become a loop.
 *
 * The departure is a `location.assign` and is observed on the spy of `stubPageReload`; «the form was
 * never drawn» is observed as the e-mail field never appearing.
 */

const MARKER = 'technic.signInVia';
const STAMP = 'technic.ssoRedirectAt';
const WAIVER = 'technic.ssoSuppressOnce';
const VITRINE = 'https://auth.su10.ru';
const ENTRY = `${SSO_LOGIN_PATH}?returnUrl=${encodeURIComponent('/')}`;

const ON = { enabled: true, entryOrigins: [VITRINE] };

afterEach(() => {
  vi.restoreAllMocks();
  // An own property shadows the document's getter; deleting it restores the jsdom default.
  Reflect.deleteProperty(document, 'referrer');
  setSsoUnavailable(false);
});

function setReferrer(value: string) {
  Object.defineProperty(document, 'referrer', { configurable: true, get: () => value });
}

function setNavigationType(type: string) {
  vi.spyOn(performance, 'getEntriesByType').mockReturnValue([
    { type } as PerformanceNavigationTiming,
  ]);
}

function renderLogin(config: Parameters<typeof ssoRoute>[0] = ON, route = '/login') {
  stubPageReload();
  const http = mockHttp({ ...signedOutRoutes(), ...ssoRoute(config) });
  renderWithSession(
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route
        path="/waste"
        element={
          <Navigate
            to="/login"
            replace
            state={{ from: { pathname: '/waste', search: '?tab=2', hash: '#row' } }}
          />
        }
      />
    </Routes>,
    { route },
  );
  return http;
}

const emailField = () => screen.queryByLabelText('Email');
const ssoButton = () => screen.queryByRole('button', { name: 'Войти через su10' });
/** Let the configuration answer and the lazy head load, so that an ABSENCE can be asserted. */
const settle = async (http: ReturnType<typeof renderLogin>) => {
  await waitFor(() => expect(http.countOf('GET /auth/sso')).toBe(1));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
};

describe('the su10 button', () => {
  it('is not there while su10 is off, and the form is', async () => {
    const http = renderLogin({ enabled: false });

    expect(await screen.findByLabelText('Email')).toBeTruthy();
    await settle(http);

    expect(ssoButton()).toBeNull();
    expect(screen.queryByText('или')).toBeNull();
  });

  it('stands above the form with «или» when su10 is on', async () => {
    renderLogin();

    const button = await screen.findByRole('button', { name: 'Войти через su10' });
    const email = screen.getByLabelText('Email');

    expect(screen.getByText('или')).toBeTruthy();
    // DOCUMENT_POSITION_FOLLOWING: the form comes after the button.
    expect(button.compareDocumentPosition(email) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('a click leaves for su10 without the brake of the automatic departure', async () => {
    renderLogin();

    fireEvent.click(await screen.findByRole('button', { name: 'Войти через su10' }));

    expect(pageAssign()).toHaveBeenCalledWith(ENTRY);
    expect(sessionStorage.getItem(STAMP)).toBeNull();
  });

  it('does not need the server for the form: it is on screen before su10 answers', async () => {
    const http = renderLogin();

    // Synchronously: no marker, no referrer — nobody waits for the configuration.
    expect(emailField()).toBeTruthy();
    await settle(http);
  });

  it('a failed configuration request leaves the form alone', async () => {
    stubPageReload();
    mockHttp({
      ...signedOutRoutes(),
      'GET /auth/sso': () => ({ status: 500, body: { code: 'x' } }),
    });
    renderWithSession(<LoginPage />, { route: '/login' });

    expect(await screen.findByLabelText('Email')).toBeTruthy();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(ssoButton()).toBeNull();
  });
});

describe('the automatic departure', () => {
  it('goes to su10 with the marker, before the form is ever drawn', async () => {
    localStorage.setItem(MARKER, 'su10');
    renderLogin();

    await waitFor(() => expect(pageAssign()).toHaveBeenCalledWith(ENTRY));

    expect(pageAssign()).toHaveBeenCalledTimes(1);
    expect(emailField()).toBeNull();
    // `assign`, not `replace`: Back from su10 must find the login entry (and the stamp brakes a loop).
    expect(Number(sessionStorage.getItem(STAMP))).toBeGreaterThan(0);
  });

  it('takes the page the person was sent from as the return address, query and hash included', async () => {
    localStorage.setItem(MARKER, 'su10');
    renderLogin(ON, '/waste');

    await waitFor(() =>
      expect(pageAssign()).toHaveBeenCalledWith(
        `${SSO_LOGIN_PATH}?returnUrl=${encodeURIComponent('/waste?tab=2#row')}`,
      ),
    );
  });

  it('goes to su10 for a referrer from the vitrine (A13), without any marker', async () => {
    setReferrer(`${VITRINE}/some/page`);
    renderLogin();

    await waitFor(() => expect(pageAssign()).toHaveBeenCalledWith(ENTRY));
    expect(emailField()).toBeNull();
  });

  it('shows the form for a referrer that is not in the list', async () => {
    setReferrer('https://example.test/page');
    renderLogin();

    expect(await screen.findByLabelText('Email')).toBeTruthy();
    expect(pageAssign()).not.toHaveBeenCalled();
  });

  it('shows the form when su10 is off, marker or not', async () => {
    localStorage.setItem(MARKER, 'su10');
    renderLogin({ enabled: false });

    expect(await screen.findByLabelText('Email')).toBeTruthy();
    expect(pageAssign()).not.toHaveBeenCalled();
  });

  it('shows the form when the storage cannot be read (a private window)', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    renderLogin();

    expect(await screen.findByLabelText('Email')).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Войти через su10' })).toBeTruthy();
    expect(pageAssign()).not.toHaveBeenCalled();
  });
});

describe('what stops the automatic departure (no loop)', () => {
  const stays = async (http: ReturnType<typeof renderLogin>) => {
    expect(await screen.findByLabelText('Email')).toBeTruthy();
    await settle(http);
    expect(pageAssign()).not.toHaveBeenCalled();
  };

  it('?sso_error= — with the words and the buttons, never a departure', async () => {
    localStorage.setItem(MARKER, 'su10');
    const http = renderLogin(ON, '/login?sso_error=failed');

    await stays(http);
    expect(screen.getByRole('alert').textContent).toContain('Не удалось войти через su10');
    expect(ssoButton()).toBeTruthy();
  });

  it('?password=1 — the stable address of the form', async () => {
    localStorage.setItem(MARKER, 'su10');
    const http = renderLogin(ON, '/login?password=1');

    await stays(http);
    expect(ssoButton()).toBeTruthy();
  });

  it('a back/forward navigation — Back from su10 shows the form', async () => {
    localStorage.setItem(MARKER, 'su10');
    setNavigationType('back_forward');
    const http = renderLogin();

    await stays(http);
  });

  it('a departure of this tab less than a minute ago', async () => {
    localStorage.setItem(MARKER, 'su10');
    sessionStorage.setItem(STAMP, String(Date.now() - 10_000));
    const http = renderLogin();

    await stays(http);
  });

  it('a departure of this tab more than a minute ago does not stop it', async () => {
    localStorage.setItem(MARKER, 'su10');
    sessionStorage.setItem(STAMP, String(Date.now() - 61_000));
    renderLogin();

    await waitFor(() => expect(pageAssign()).toHaveBeenCalledWith(ENTRY));
  });

  it('the waiver of the person\u2019s own sign-out — once, then it is spent', async () => {
    localStorage.setItem(MARKER, 'su10');
    setReferrer(`${VITRINE}/realms/x/protocol/openid-connect/logout`);
    sessionStorage.setItem(WAIVER, '1');
    const http = renderLogin();

    await stays(http);
    expect(sessionStorage.getItem(WAIVER)).toBeNull();
  });

  it('su10 reported unavailable a moment ago', async () => {
    localStorage.setItem(MARKER, 'su10');
    setSsoUnavailable(true);
    const http = renderLogin();

    await stays(http);
    expect(screen.getByRole('alert').textContent).toContain('Единый вход сейчас недоступен');
  });
});

describe('the words of ?sso_error=', () => {
  const WORDS: Record<(typeof SSO_LOGIN_ERRORS)[number], string> = {
    state: 'страница входа устарела',
    maintenance: 'технические работы',
    unavailable: 'Единый вход сейчас недоступен',
    driver_closed: 'Карточка водителя закрыта',
    access_denied: 'отменён или отклонён',
    failed: 'Не удалось войти через su10',
  };

  it.each(SSO_LOGIN_ERRORS)('%s says what happened and leaves the password form', async (code) => {
    renderLogin(ON, `/login?sso_error=${code}`);

    expect((await screen.findByRole('alert')).textContent).toContain(WORDS[code]);
    expect(screen.getByLabelText('Email')).toBeTruthy();
  });

  it('an unknown code reads as the general failure', async () => {
    renderLogin(ON, '/login?sso_error=whatever');

    expect((await screen.findByRole('alert')).textContent).toContain(WORDS.failed);
  });
});
