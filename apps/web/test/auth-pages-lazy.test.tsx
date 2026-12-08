import { describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import App from '../src/App';
import { mockHttp } from './http';
import { renderWithSession } from './render';
import { signedOutRoutes } from './session-routes';

/**
 * The first screen of a signed-out visitor is the login form, so `/login` is in the entry and
 * renders at once. The registration, the mail links and the password change are opened rarely:
 * their code loads on demand, behind the spinner of `App`, and an import that resolves lands the
 * page in the same place.
 */

describe('the pages of the sign-in family load on demand, the login page does not', () => {
  it('/login renders without a round trip', () => {
    mockHttp(signedOutRoutes());

    renderWithSession(<App />, { route: '/login' });

    expect(screen.getByRole('button', { name: 'Войти' })).toBeDefined();
  });

  it('/reset-password is not there at once and appears when its code has loaded', async () => {
    mockHttp(signedOutRoutes());

    renderWithSession(<App />, { route: '/reset-password' });

    expect(screen.queryByText('Ссылка неполная')).toBeNull();
    expect(await screen.findByText('Ссылка неполная')).toBeDefined();
  });
});
