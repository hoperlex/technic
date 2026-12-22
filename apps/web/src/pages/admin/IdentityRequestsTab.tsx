import { lazy } from 'react';
import { IdentityRequestRegistry } from '@widgets/identity-request-registry';

/**
 * The account form and the unlink confirmation come from the accounts tab's module on first use — not through a chunk of its
 * own (see `RequestAccountCreator.tsx`).
 */
const AccountCreator = lazy(() =>
  import('./UsersTab').then((module) => ({ default: module.RequestAccountCreator })),
);
const UnlinkConfirm = lazy(() =>
  import('./UsersTab').then((module) => ({ default: module.IdentityUnlinkConfirm })),
);

/** «Заявки на доступ» (ADR 0266): the tab itself is the registry; the page only places it. */
export function IdentityRequestsTab() {
  return (
    <div style={{ height: '100%' }}>
      <IdentityRequestRegistry AccountCreator={AccountCreator} UnlinkConfirm={UnlinkConfirm} />
    </div>
  );
}
