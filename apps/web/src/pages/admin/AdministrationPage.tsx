import { lazy } from 'react';
import { AsyncTabs } from '@shared/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useIsMobile } from '@shared/lib';
import { shouldRefreshSectionTabQuery } from '@shared/config';
import { useAuth } from '@entities/session';
import { ADMIN_PAGE_PERMISSIONS } from '@technic/contracts';
import { IdentityRequestsTabLabel } from './IdentityRequestsTabLabel';

const UsersTab = lazy(() => import('./UsersTab').then((module) => ({ default: module.UsersTab })));
const IdentityRequestsTab = lazy(() =>
  import('./IdentityRequestsTab').then((module) => ({ default: module.IdentityRequestsTab })),
);
const AccessTab = lazy(() =>
  import('./AccessTab').then((module) => ({ default: module.AccessTab })),
);
const MailingsTab = lazy(() =>
  import('./MailingsTab').then((module) => ({ default: module.MailingsTab })),
);
const DirectoryTransferTab = lazy(() =>
  import('./DirectoryTransferTab').then((module) => ({ default: module.DirectoryTransferTab })),
);
const ManualsTab = lazy(() =>
  import('./ManualsTab').then((module) => ({ default: module.ManualsTab })),
);
const ExportsTab = lazy(() =>
  import('./ExportsTab').then((module) => ({ default: module.ExportsTab })),
);

export function AdministrationPage() {
  // Compact phone tabs match directories: at 360 px the regular strip takes height the list needs.
  const isMobile = useIsMobile();
  const { can } = useAuth();
  const qc = useQueryClient();
  /**
   * Visited tabs stay mounted, so their active observers refresh on a section tab switch.
   * Inactive entries belong to screens that are not open, while shell reads follow their own
   * freshness policy. Directory import deliberately invalidates the full cache at its own source.
   */
  const refreshOnSwitch = () =>
    void qc.invalidateQueries({
      type: 'active',
      predicate: shouldRefreshSectionTabQuery,
    });
  // Gate tabs by permission, not role: notification management and access management need not
  // belong to the same person.
  const items = [
    ...(can('users.manage')
      ? [{ key: 'users', label: 'Пользователи', children: <UsersTab /> }]
      : []),
    // su10 access requests (ADR 0266, D8) have their own tab and badge: password registrations stay
    // in «Пользователи». The same grant as the accounts: the decision creates or links an account.
    ...(can('users.manage')
      ? [
          {
            key: 'identity-requests',
            label: <IdentityRequestsTabLabel />,
            children: <IdentityRequestsTab />,
          },
        ]
      : []),
    // The access display (docs/permissions-tab-plan.md) shares the account-management grant:
    // users issue access next door and inspect its result here. With no actions of its own,
    // the display needs no separate permission.
    ...(can('users.manage') ? [{ key: 'access', label: 'Права', children: <AccessTab /> }] : []),
    ...(can('mailings.read')
      ? [{ key: 'mailings', label: 'Рассылки', children: <MailingsTab /> }]
      : []),
    // File-based directory exchange (ADR 0073) has one owner here, not an action on each
    // directory tab. It also covers directories without tabs: vehicle kinds, models,
    // qualification categories and specification bindings.
    ...(can('directories.export')
      ? [
          {
            key: 'directory-transfer',
            label: 'Обмен справочниками',
            children: <DirectoryTransferTab />,
          },
        ]
      : []),
    // Manual authors need not be administrators (docs/manuals-plan.md): manuals.manage is
    // assignable and independently opens this page through ADMIN_PAGE_PERMISSIONS, the common
    // source for all three entry gates (§3.6).
    ...(can('manuals.manage')
      ? [{ key: 'manuals', label: 'Руководства', children: <ManualsTab /> }]
      : []),
    // Operational exports share one tab (docs/analytics-summary-export-plan.md, R1); its own
    // registry selects the workbook. analytics.export opens the section by itself, like
    // manuals.manage. The readings report does not (ADR 0241): its home is the garage header and
    // managers and mechanics hold it by role, so it shows here only to someone the page admits by
    // another right — otherwise its right alone would open a page outside ADMIN_PAGE_PERMISSIONS.
    ...(can('analytics.export') ||
    (can('vehicleReadings.export') && ADMIN_PAGE_PERMISSIONS.some((permission) => can(permission)))
      ? [{ key: 'exports', label: 'Выгрузки', children: <ExportsTab /> }]
      : []),
  ];
  return (
    <div style={{ height: '100%' }}>
      <AsyncTabs
        className="full-height-tabs"
        size={isMobile ? 'small' : undefined}
        defaultActiveKey={items[0]?.key}
        onChange={refreshOnSwitch}
        items={items}
      />
    </div>
  );
}
