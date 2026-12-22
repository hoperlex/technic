import { Suspense, useSyncExternalStore } from 'react';
import { useLocation } from 'react-router';
import { isSsoUnavailable, subscribeSsoUnavailable } from '@shared/api';
import { SsoUnavailablePage } from '@pages/auth';

/**
 * The layer «Единый вход недоступен» over the portal. Not on `/login`: the login form is exactly
 * where the way out is (its own notice says so), and a layer there would cover it — and after the
 * «Войти по паролю портала» button reload it would cover it again, since the bootstrap meets the
 * same refusal.
 *
 * The flag is raised by the transport on 503 `sso_unavailable` and lowered by the first `/auth/me`
 * that succeeds or by a password sign-in (`shared/api/ssoState.ts`).
 */
export function SsoUnavailableGate() {
  const down = useSyncExternalStore(subscribeSsoUnavailable, isSsoUnavailable);
  const { pathname } = useLocation();
  if (!down || pathname === '/login') return null;
  return (
    <Suspense fallback={null}>
      <SsoUnavailablePage />
    </Suspense>
  );
}
