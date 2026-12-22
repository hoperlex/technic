import { describe, expect, it } from 'vitest';
import { fireEvent, screen } from '@testing-library/react';
import { Route, Routes } from 'react-router';
import {
  SSO_ACCESS_REVOKED_ERROR_CODE,
  SSO_ACCESS_REVOKED_MESSAGE,
  TEMPORARY_PASSWORD_EXPIRED_ERROR_CODE,
  TEMPORARY_PASSWORD_EXPIRED_MESSAGE,
} from '@technic/contracts';
import { apiError, mockHttp } from './http';
import { renderWithSession } from './render';
import { signedOutRoutes } from './session-routes';
import { LoginPage } from '../src/pages/auth';

/**
 * The two refusals of password sign-in that stage 2 adds (ADR 0266): su10 revoked the access of a
 * linked account (D7), and the temporary password of an account made from an access request
 * expired (D10). The server words both; the form must show its words as they are, because they
 * name the next step — «обратитесь к администратору» or «попросите сбросить пароль» — and a generic
 * «ошибка входа» would send the person to retry a password that is, in fact, right.
 */

describe.each([
  [SSO_ACCESS_REVOKED_ERROR_CODE, SSO_ACCESS_REVOKED_MESSAGE],
  [TEMPORARY_PASSWORD_EXPIRED_ERROR_CODE, TEMPORARY_PASSWORD_EXPIRED_MESSAGE],
])('a %s refusal on the login form', (code, message) => {
  it('shows the server message and keeps the form', async () => {
    const http = mockHttp({
      ...signedOutRoutes(),
      'POST /auth/login': () => apiError(403, { code, message }),
    });
    renderWithSession(
      <Routes>
        <Route path="/login" element={<LoginPage />} />
      </Routes>,
      { route: '/login' },
    );

    fireEvent.change(await screen.findByLabelText('Email'), {
      target: { value: 'linked@example.test' },
    });
    fireEvent.change(screen.getByLabelText('Пароль'), { target: { value: 'pravilnyy-parol' } });
    fireEvent.click(screen.getByRole('button', { name: 'Войти' }));

    expect(await screen.findByText(message)).toBeTruthy();
    expect(http.countOf('POST /auth/login')).toBe(1);
    // The person stays on the form: nothing signed in.
    expect(screen.getByRole('button', { name: 'Войти' })).toBeTruthy();
  });
});
