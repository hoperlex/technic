import { Alert, Button, Segmented, Select, Space } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import {
  IDENTITY_REQUEST_FILTERS,
  identityRequestFilterLabels,
  type IdentityRequestDto,
  type IdentityRequestFilter,
} from '@technic/contracts';
import { useIsMobile } from '@shared/lib';
import { DataTable, PageTableLayout } from '@shared/ui';
import {
  PAGE_SIZE,
  useIdentityRequestRegistry,
  type RegistryParts,
} from '../model/useIdentityRequestRegistry';
import { IdentityHoldBanner } from './IdentityHoldBanner';
import { identityRequestCard } from './requestCard';
import { identityRequestColumns } from './requestColumns';

const FILTER_OPTIONS = IDENTITY_REQUEST_FILTERS.map((value) => ({
  value,
  label: identityRequestFilterLabels[value],
}));

/**
 * The tab «Заявки на доступ» (ADR 0266): people su10 let into «АВТО» and the decision each one
 * waits for. It works without Keycloak — the sync only adds to what sign-ins have already put here.
 */
export function IdentityRequestRegistry(parts: RegistryParts) {
  const model = useIdentityRequestRegistry(parts);
  const isMobile = useIsMobile();
  const { actions, hold, sync } = model;
  const columns = identityRequestColumns({ actionsFor: model.actionsFor, busy: model.busy });
  const card = identityRequestCard(model.actionsFor);

  const filters = isMobile ? (
    <Select<IdentityRequestFilter>
      value={model.status}
      options={FILTER_OPTIONS}
      onChange={model.selectStatus}
      style={{ width: '100%' }}
    />
  ) : (
    <Segmented<IdentityRequestFilter>
      value={model.status}
      options={FILTER_OPTIONS}
      onChange={model.selectStatus}
    />
  );

  return (
    <PageTableLayout
      filters={filters}
      extra={
        <Button icon={<ReloadOutlined />} loading={sync.pending} onClick={sync.run}>
          Проверить доступы
        </Button>
      }
      toolbar={
        hold || sync.note || model.isError ? (
          <Space orientation="vertical" size={8} style={{ width: '100%' }}>
            {hold ? (
              <IdentityHoldBanner
                hold={hold}
                busy={model.busy}
                onApply={() => actions.applyHold(hold)}
                onDismiss={() => actions.dismissHold(hold)}
              />
            ) : null}
            {sync.note ? <Alert type="info" showIcon title={sync.note} /> : null}
            {model.isError ? (
              <Alert
                type="error"
                showIcon
                title="Не удалось загрузить заявки — обновите страницу"
              />
            ) : null}
          </Space>
        ) : undefined
      }
    >
      <DataTable<IdentityRequestDto>
        columns={columns}
        card={card}
        data={model.pageRows}
        total={model.total}
        loading={model.isLoading}
        page={model.page}
        pageSize={PAGE_SIZE}
        onChange={({ page }) => model.setPage(page)}
      />
      {model.creator}
      {actions.node}
    </PageTableLayout>
  );
}
