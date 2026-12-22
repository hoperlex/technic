import { lazy } from 'react';

// The login page is the entry's own first screen: `/login` must render without a round trip. The
// other public pages (and the password change) are opened rarely, so their code, the captcha field
// included, loads on demand. A static re-export would keep them in the initial bundle even though
// App asks this entry only for the factories.
export { LoginPage } from './LoginPage';

export const ChangePasswordPage = lazy(() =>
  import('./ChangePasswordPage').then((module) => ({ default: module.ChangePasswordPage })),
);
export const ForgotPasswordPage = lazy(() =>
  import('./ForgotPasswordPage').then((module) => ({ default: module.ForgotPasswordPage })),
);
export const ResetPasswordPage = lazy(() =>
  import('./ResetPasswordPage').then((module) => ({ default: module.ResetPasswordPage })),
);
export const VerifyEmailPage = lazy(() =>
  import('./VerifyEmailPage').then((module) => ({ default: module.VerifyEmailPage })),
);

// su10's pages and the words of `?sso_error=`: lazy, in one chunk (see `ssoLazy.ts`).
export {
  AccessRequestedPage,
  NoAccessPage,
  RegisterPage,
  SsoLoginHead,
  SsoUnavailablePage,
} from './ssoLazy';
