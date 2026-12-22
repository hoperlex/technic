/**
 * Публичный вход сегмента запросов: снаружи берут `@shared/api`, а не отдельные модули внутри.
 * Так линт границ отличает «слой пользуется тем, что ему разрешено» от «кто-то залез внутрь».
 */
export { createQueryKeys } from './createQueryKeys';
export { listQueryOptions } from './listQueryOptions';
export type { QueryKeyDefinitions, QueryKeys } from './createQueryKeys';
export * from './clientContract';
export * from './http';
export * from './maintenance';
export * from './resource';
export * from './session';
export { isSsoUnavailable, setSsoUnavailable, subscribeSsoUnavailable } from './ssoState';
export * from './dadata';
// Not `export *`: the transport and the check keep their internals (`sendRequest`, `readMe`) to
// themselves.
export {
  checkSession,
  confirmSignIn,
  __resetSessionCheckForTests,
  type SessionCheck,
} from './sessionCheck';
export { announceAccount, watchSession, __resetSessionWatchForTests } from './sessionWatch';
export { __resetTransportForTests } from './transport';
