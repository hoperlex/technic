import { lazy } from 'react';

// The pages su10 sends a visitor to when the portal does not let them in, the layer over the portal
// while su10 is unreachable and the words of `?sso_error=`: one chunk for all of them (see
// `ssoPages.ts`), opened rarely and kept out of the entry.
export const NoAccessPage = lazy(() =>
  import('./ssoPages').then((module) => ({ default: module.NoAccessPage })),
);
export const AccessRequestedPage = lazy(() =>
  import('./ssoPages').then((module) => ({ default: module.AccessRequestedPage })),
);
export const SsoUnavailablePage = lazy(() =>
  import('./ssoPages').then((module) => ({ default: module.SsoUnavailablePage })),
);
export const SsoLoginHead = lazy(() =>
  import('./ssoPages').then((module) => ({ default: module.SsoLoginHead })),
);

// The registration page shares the chunk (see `ssoPages.ts`), so its factory is here with the rest.
export const RegisterPage = lazy(() =>
  import('./ssoPages').then((module) => ({ default: module.RegisterPage })),
);
