import { Badge, Space } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { identityRequestPendingCountQuery } from '@entities/identity-request';

/**
 * The label of «Заявки на доступ» with its badge (D8).
 *
 * It is part of the administration page, not of the tab: the badge must be asked before the tab is
 * opened, so the question — and the slice behind it — is on the first download of the page, whose
 * size is held to the byte. That is why `@entities/identity-request` holds only keys, handles and
 * queries, and why this file has no lazy twin: a separate chunk for a label that is needed at once
 * made Rolldown re-split the shared UI chunks and added kilobytes to every page's first download.
 *
 * The red dot is the brake: links su10 revoked are held for a decision, and an administrator who
 * never opens the tab must still see that something waits.
 */
export function IdentityRequestsTabLabel() {
  const { data } = useQuery(identityRequestPendingCountQuery());
  return (
    <Space size={6}>
      <span>Заявки на доступ</span>
      <Badge count={data?.count ?? 0} size="small" color="gold" />
      {data && data.held > 0 ? (
        <Badge dot status="error" title="Придержан отзыв доступа — решите во вкладке" />
      ) : null}
    </Space>
  );
}
