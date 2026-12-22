/**
 * Everything of the su10 sign-in that is not the login form itself, behind ONE dynamic import, in the
 * same chunk as the registration page.
 *
 * Why not a chunk of its own: the bundler splits a shared antd module (Button, Card, Typography,
 * Input, Alert) into a chunk per distinct SET of chunks that import it, and every such chunk is in the
 * entry's closure. A chunk of its own with this mix of components was measured at +2 KB gzip on the
 * entry, for pages that are almost never opened; the budget is byte-exact. The registration page
 * imports a superset of the same antd components, so sharing its chunk adds no new set.
 */
export { RegisterPage } from './RegisterPage';
export { AccessRequestedPage } from './AccessRequestedPage';
export { NoAccessPage } from './NoAccessPage';
export { SsoLoginHead } from './SsoLoginHead';
export { SsoUnavailablePage } from './SsoUnavailablePage';
