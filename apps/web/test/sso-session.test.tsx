import { afterEach, describe, expect, it } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { Route, Routes } from 'react-router';
import {
  SSO_IDLE_ERROR_CODE,
  SSO_LOGIN_PATH,
  SSO_NO_ACCESS_ERROR_CODE,
  SSO_SESSION_EXPIRED_ERROR_CODE,
  SSO_UNAVAILABLE_ERROR_CODE,
  type LogoutResultDto,
} from '@technic/contracts';
import { apiFetch, checkSession, onNoAccess, setSsoUnavailable } from '@shared/api';
import { useAuth } from '@entities/session';
import { apiError, json, mockHttp, type RouteMap } from './http';
import { renderWithSession, renderWithUser } from './render';
import {
  noSession,
  pageAssign,
  signInTab,
  signedInRoutes,
  signedOutRoutes,
  ssoRoute,
  stubPageReload,
  unauthorized,
} from './session-routes';
import { authUser, loginResponse } from './factories/auth';
import App from '../src/App';
import { ProtectedRoute } from '../src/app/routing/ProtectedRoute';
import { LoginPage } from '../src/pages/auth';

/**
 * What the portal does with an su10 session (plan `docs/sso-integration-plan.md`, §6 «Web»): the
 * marker, the two sign-outs, and the four answers of the server that are NOT «sign in again».
 */

const MARKER = 'technic.signInVia';
const WAIVER = 'technic.ssoSuppressOnce';
const SSO_USER = authUser({ id: 'sso-user', sessionMethod: 'sso', email: 'sso@example.test' });
const PASSWORD_USER = authUser({ id: 'pw-user', email: 'pw@example.test' });
const END_SESSION =
  'https://auth.su10.ru/realms/su10/protocol/openid-connect/logout?id_token_hint=x';

afterEach(() => setSsoUnavailable(false));

/** A probe that shows the session and offers both sign-outs; `done` is set only if they settle. */
function Probe() {
  const { status, user, logout, logoutAll } = useAuth();
  const [done, setDone] = useState('');
  return (
    <div>
      <span>{`${status}:${user?.email ?? '-'}`}</span>
      <button onClick={() => void logout().then(() => setDone('logout-settled'))}>out</button>
      <button onClick={() => void logoutAll().then(() => setDone('all-settled'))}>all</button>
      <span>{done}</span>
    </div>
  );
}

describe('the marker', () => {
  it('is set when the server says the session is an su10 one', async () => {
    mockHttp(signedInRoutes(SSO_USER));
    renderWithSession(<Probe />);

    await screen.findByText('authenticated:sso@example.test');

    expect(localStorage.getItem(MARKER)).toBe('su10');
  });

  it('is not set by a password session', async () => {
    mockHttp(signedInRoutes(PASSWORD_USER));
    renderWithSession(<Probe />);

    await screen.findByText('authenticated:pw@example.test');

    expect(localStorage.getItem(MARKER)).toBeNull();
  });

  it('is cleared by a password sign-in', async () => {
    localStorage.setItem(MARKER, 'su10');
    let signedIn = false;
    mockHttp({
      ...signedOutRoutes(),
      'GET /auth/me': () => (signedIn ? json(PASSWORD_USER) : unauthorized()),
      'POST /auth/login': () => {
        signedIn = true;
        return json(loginResponse(PASSWORD_USER));
      },
    });
    renderWithSession(
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="*" element={<div>портал</div>} />
      </Routes>,
      { route: '/login' },
    );

    fireEvent.change(await screen.findByLabelText('Email'), {
      target: { value: 'pw@example.test' },
    });
    fireEvent.change(screen.getByLabelText('Пароль'), { target: { value: 'pass-1234' } });
    fireEvent.click(screen.getByRole('button', { name: 'Войти' }));

    await screen.findByText('портал');
    expect(localStorage.getItem(MARKER)).toBeNull();
  });
});

describe('«Выйти» and «Выйти везде»', () => {
  const routes = (answer: LogoutResultDto): RouteMap => ({
    ...signedInRoutes(SSO_USER),
    'POST /auth/logout': () => json(answer),
    'POST /auth/logout-all': () => json(answer),
  });

  it('a password session signs out in the tab: the marker goes, nothing is left for', async () => {
    localStorage.setItem(MARKER, 'su10');
    stubPageReload();
    const http = mockHttp({ ...routes({ ok: true }), ...signedInRoutes(PASSWORD_USER) });
    renderWithSession(<Probe />);
    await screen.findByText('authenticated:pw@example.test');

    fireEvent.click(screen.getByText('out'));

    await screen.findByText('unauthenticated:-');
    expect(http.countOf('POST /auth/logout')).toBe(1);
    expect(localStorage.getItem(MARKER)).toBeNull();
    expect(pageAssign()).not.toHaveBeenCalled();
  });

  it.each([
    ['out', 'POST /auth/logout'],
    ['all', 'POST /auth/logout-all'],
  ])(
    '%s of an su10 session leaves through endSessionUrl and never returns to the form',
    async (button, route) => {
      stubPageReload();
      const http = mockHttp(routes({ ok: true, endSessionUrl: END_SESSION }));
      renderWithSession(<Probe />);
      await screen.findByText('authenticated:sso@example.test');
      expect(localStorage.getItem(MARKER)).toBe('su10');

      fireEvent.click(screen.getByText(button));

      await waitFor(() => expect(pageAssign()).toHaveBeenCalledWith(END_SESSION));
      expect(http.countOf(route)).toBe(1);
      // Cleared, and the waiver is set BEFORE leaving: the page Keycloak sends back must not bounce.
      expect(localStorage.getItem(MARKER)).toBeNull();
      expect(sessionStorage.getItem(WAIVER)).toBe('1');
      // The tab did not mount the login form on the way out (it would have spent the waiver) and the
      // promise the caller waits on never settles: no `navigate('/login')` runs after it.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(screen.queryByText(/settled/)).toBeNull();
      expect(screen.getByText('authenticated:sso@example.test')).toBeTruthy();
    },
  );

  it('refuses an endSessionUrl that is not a web address', async () => {
    stubPageReload();
    mockHttp(routes({ ok: true, endSessionUrl: 'javascript:alert(1)' }));
    renderWithSession(<Probe />);
    await screen.findByText('authenticated:sso@example.test');

    fireEvent.click(screen.getByText('out'));

    await screen.findByText('unauthenticated:-');
    expect(pageAssign()).not.toHaveBeenCalled();
  });
});

describe('the forced password change is for password sessions only (A7)', () => {
  const portal = (user: ReturnType<typeof authUser>) =>
    renderWithUser(
      <Routes>
        <Route element={<ProtectedRoute />}>
          <Route index element={<div>портал</div>} />
          <Route path="/change-password" element={<div>форма смены</div>} />
        </Route>
      </Routes>,
      { user },
    );

  it('sends a password session with a temporary password to the form', async () => {
    portal(authUser({ mustChangePassword: true }));
    expect(await screen.findByText('форма смены')).toBeTruthy();
  });

  it('lets an su10 session through even if the flag is set', async () => {
    portal(authUser({ mustChangePassword: true, sessionMethod: 'sso' }));
    expect(await screen.findByText('портал')).toBeTruthy();
  });
});

describe('401 session_expired', () => {
  it('ends the session of the tab like any lost session (the login page takes it from there)', async () => {
    const ended = () =>
      apiError(401, { code: SSO_SESSION_EXPIRED_ERROR_CODE, message: 'Сессия su10 завершена' });
    mockHttp({ 'GET /objects': ended, 'GET /auth/me': ended, 'POST /auth/session': noSession });
    const state = signInTab(SSO_USER);

    await expect(apiFetch('/objects')).rejects.toMatchObject({ status: 401 });

    expect(state.expired).toBe(1);
  });
});

describe('401 idle', () => {
  const idle = () => apiError(401, { code: SSO_IDLE_ERROR_CODE, message: 'Нет активности' });

  it('pauses background requests until the first action and does not end the session', async () => {
    let phase: 'idle' | 'ok' = 'idle';
    const http = mockHttp({
      'GET /poll': () => (phase === 'idle' ? idle() : json({ n: 1 })),
      'GET /person': () => json({ ok: true }),
    });
    const state = signInTab(SSO_USER);

    await expect(apiFetch('/poll', { background: true })).rejects.toMatchObject({
      code: SSO_IDLE_ERROR_CODE,
    });
    // Nothing was re-checked and nothing ended: the server revoked nothing.
    expect(http.countOf('GET /auth/me')).toBe(0);
    expect(state.expired).toBe(0);

    // Paused: the next background request does not even leave the tab, though the server would
    // now answer it.
    phase = 'ok';
    await expect(apiFetch('/poll', { background: true })).rejects.toMatchObject({
      code: SSO_IDLE_ERROR_CODE,
    });
    expect(http.countOf('GET /poll')).toBe(1);
    // A request of a person is never paused.
    await apiFetch('/person');

    // The first action resumes it.
    fireEvent.pointerDown(document.body);
    await expect(apiFetch('/poll', { background: true })).resolves.toEqual({ n: 1 });
    expect(http.countOf('GET /poll')).toBe(2);
  });
});

describe('401 idle on the look at the session itself', () => {
  it('is no verdict: it neither signs the tab out nor tries the exchange', async () => {
    const http = mockHttp({
      'GET /auth/me': () => apiError(401, { code: SSO_IDLE_ERROR_CODE, message: 'Нет активности' }),
    });
    const state = signInTab(SSO_USER);

    await expect(checkSession()).resolves.toEqual({ status: 'idle' });

    expect(http.countOf('POST /auth/session')).toBe(0);
    expect(state.expired).toBe(0);
  });
});

describe('403 no_access', () => {
  it('ends the session and tells the provider and the router', async () => {
    mockHttp({
      'GET /objects': () =>
        apiError(403, { code: SSO_NO_ACCESS_ERROR_CODE, message: 'Нет доступа' }),
    });
    const state = signInTab(SSO_USER);
    let told = 0;
    onNoAccess(() => {
      told += 1;
    });

    await expect(apiFetch('/objects')).rejects.toMatchObject({ status: 403 });

    expect(told).toBe(1);
    // It is not the ordinary end: `expired` leads to the login form, this leads to /no-access.
    expect(state.expired).toBe(0);
  });

  it('takes the open portal to /no-access', async () => {
    mockHttp({
      ...signedInRoutes(SSO_USER),
      ...ssoRoute({ enabled: true }),
      'GET /objects': () =>
        apiError(403, { code: SSO_NO_ACCESS_ERROR_CODE, message: 'Нет доступа' }),
    });
    renderWithSession(<App />, { route: '/change-password' });
    await screen.findByText('Смена пароля');

    await act(async () => {
      await apiFetch('/objects').catch(() => undefined);
    });

    // The page is a lazy chunk, and the first import in a cold test process is slow.
    expect(await screen.findByText('Нет доступа к АВТО', {}, { timeout: 8000 })).toBeTruthy();
  });
});

describe('503 sso_unavailable', () => {
  const down = () =>
    apiError(503, { code: SSO_UNAVAILABLE_ERROR_CODE, message: 'Единый вход недоступен' });

  it('does not make the bootstrap wait and retry: the login form with the notice appears', async () => {
    const http = mockHttp({
      'GET /auth/me': down,
      'POST /auth/session': noSession,
      ...ssoRoute({ enabled: true }),
    });
    renderWithSession(<App />, { route: '/login' });

    expect(await screen.findByLabelText('Email')).toBeTruthy();
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Единый вход сейчас недоступен',
    );
    // The first retry of a waiting bootstrap would come after a second.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1300));
    });
    expect(http.countOf('GET /auth/me')).toBe(1);
    expect(screen.queryByText('Нет связи с сервером. Повторяем подключение…')).toBeNull();
  });

  it('puts «Единый вход недоступен» over the portal, with the way out by password', async () => {
    stubPageReload();
    mockHttp({
      ...signedInRoutes(SSO_USER),
      ...ssoRoute({ enabled: true }),
      'GET /objects': down,
    });
    renderWithSession(<App />, { route: '/change-password' });
    await screen.findByText('Смена пароля');

    await act(async () => {
      await apiFetch('/objects').catch(() => undefined);
    });

    expect(await screen.findByText('Единый вход недоступен')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Войти по паролю портала' }));
    expect(pageAssign()).toHaveBeenCalledWith('/login?password=1');
  });

  it('does not cover the login form', async () => {
    mockHttp({ ...signedOutRoutes(), ...ssoRoute({ enabled: true }) });
    setSsoUnavailable(true);
    renderWithSession(<App />, { route: '/login' });

    expect(await screen.findByLabelText('Email')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Повторить' })).toBeNull();
  });
});

describe('the pages su10 sends a visitor to', () => {
  it('/no-access names the way on: the password, or leaving', async () => {
    stubPageReload();
    localStorage.setItem(MARKER, 'su10');
    const http = mockHttp({
      ...signedOutRoutes(),
      ...ssoRoute({ enabled: true }),
      'POST /auth/logout': () => json({ ok: true }),
    });
    renderWithSession(<App />, { route: '/no-access' });

    expect(await screen.findByText('Нет доступа к АВТО')).toBeTruthy();
    screen.getByText('Запросите доступ у администратора.');

    // «Войти по паролю портала» is the form, not another trip to su10 (the marker is still set).
    fireEvent.click(screen.getByRole('button', { name: 'Войти по паролю портала' }));
    expect(await screen.findByLabelText('Email')).toBeTruthy();
    expect(pageAssign()).not.toHaveBeenCalled();
    expect(http.countOf('POST /auth/logout')).toBe(0);
  });

  it('/no-access «Выйти» signs out and clears the marker', async () => {
    localStorage.setItem(MARKER, 'su10');
    stubPageReload();
    const http = mockHttp({
      ...signedOutRoutes(),
      ...ssoRoute({ enabled: true }),
      'POST /auth/logout': () => json({ ok: true }),
    });
    renderWithSession(<App />, { route: '/no-access' });
    await screen.findByText('Нет доступа к АВТО');

    fireEvent.click(screen.getByRole('button', { name: 'Выйти' }));

    await waitFor(() => expect(http.countOf('POST /auth/logout')).toBe(1));
    expect(localStorage.getItem(MARKER)).toBeNull();
  });

  it('/access-requested promises the approval and «Проверить ещё раз» goes through su10', async () => {
    stubPageReload();
    mockHttp({ ...signedOutRoutes(), ...ssoRoute({ enabled: true }) });
    renderWithSession(<App />, { route: '/access-requested' });

    expect(
      await screen.findByText(
        'Заявка отправлена администратору портала. Вход откроется после её одобрения.',
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Проверить ещё раз' }));

    expect(pageAssign()).toHaveBeenCalledWith(
      `${SSO_LOGIN_PATH}?returnUrl=${encodeURIComponent('/')}`,
    );
    expect(screen.getByRole('button', { name: 'Выйти' })).toBeTruthy();
  });
});

describe('the password of the single sign-on', () => {
  const profile = (user: ReturnType<typeof authUser>, http: RouteMap = {}) => {
    const mock = mockHttp({
      ...signedInRoutes(user),
      ...ssoRoute({ enabled: true, accountUrl: 'https://auth.su10.ru/realms/su10/account' }),
      ...http,
    });
    renderWithSession(<App />, { route: '/change-password' });
    return mock;
  };

  it('is a link on the password page of an su10 session, next to the portal password', async () => {
    profile(SSO_USER);

    const link = await screen.findByRole('link', { name: 'Пароль единого входа' });

    expect(link.getAttribute('href')).toBe('https://auth.su10.ru/realms/su10/account');
    // The portal's own password change stays (D1).
    expect(screen.getByLabelText('Текущий пароль')).toBeTruthy();
  });

  it('is not offered to a password session, which does not even ask the server about su10', async () => {
    const http = profile(PASSWORD_USER);

    await screen.findByText('Смена пароля');

    expect(screen.queryByRole('link', { name: 'Пароль единого входа' })).toBeNull();
    expect(http.countOf('GET /auth/sso')).toBe(0);
  });
});
