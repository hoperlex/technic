/**
 * The vocabulary of the portal cookie session (ADR 0261): header names, the CSRF cookie names and
 * the codes of the refusals that belong to the session.
 *
 * It is re-exported from the contracts and not spelled again here, because the server and the tab
 * must agree on every name: a tab that echoes `X-Csrf` while the server reads `X-CSRF-Token` fails
 * only at the first write. This is the one place in the transport that imports `@technic/contracts`;
 * the rule that keeps `shared` free of portal rules (`no-restricted-imports`) is about domain
 * rules, and a header name is a protocol constant, not a rule.
 */
/* eslint-disable no-restricted-imports -- protocol constants shared with the server, see above */
export {
  AUTH_CHANGED_HEADER,
  BACKGROUND_HEADER,
  CSRF_HEADER,
  EXPECTED_USER_HEADER,
  PORTAL_CSRF_COOKIE_NAMES,
  PORTAL_SESSION_ERROR_CODES,
  SSO_IDLE_ERROR_CODE,
  SSO_NO_ACCESS_ERROR_CODE,
  SSO_UNAVAILABLE_ERROR_CODE,
} from '@technic/contracts';
/* eslint-enable no-restricted-imports */
