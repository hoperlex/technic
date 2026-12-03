import type { ReactNode } from 'react';
import { Segmented, Space } from 'antd';
import { SearchOutlined } from '@ant-design/icons';
import { MarkAllChatReadButton } from '@features/service-chat';
import { DeferredSearchInput } from '@shared/ui';
import { useIsMobile, type BaseParams } from '@shared/lib';
import type { ServiceListFilters } from './serviceRequestFilters';
import type { ServiceQueueControl } from './serviceRequestQueues';

/**
 * The bar above the request table: the search box, the queue presets and «Отметить все
 * прочитанными». Split from `RequestsTab` for length; what it shows depends on three facts the
 * page already owns (the mode banner, the queue switch, the query), so they come in as props.
 */
export function ServiceRequestsToolbar({
  search,
  onSearch,
  banner,
  queue,
  query,
}: {
  search: string | undefined;
  onSearch: (value: string | undefined) => void;
  /** The «предыдущие» mode banner; present only while the mode is on. */
  banner: ReactNode;
  queue: ServiceQueueControl;
  /** The list query that selected the rows on screen. */
  query: BaseParams & ServiceListFilters;
}) {
  const isMobile = useIsMobile();
  return (
    <Space wrap>
      {/* One box for everything a request is recognised by (customer remark 1, ADR 0252). It
          also stands in the «предыдущие» mode: typing in it drops the mode silently
          (`serviceRepeatQuery`) — the same door the column loupe was. On the phone the search
          lives in the bar above the list. */}
      {!isMobile && (
        <DeferredSearchInput
          value={search}
          prefix={<SearchOutlined />}
          placeholder="Что ищем?"
          aria-label="Поиск по заявкам"
          title="Номер заявки, техника, инвентарный и серийный номер, заявитель, автор, исполнитель, сервис, объект"
          style={{ width: 280 }}
          onChange={onSearch}
        />
      )}
      {/* In the «предыдущие» mode the mode banner stands instead of the queues: a queue would add
          to `repeatFor` a filter the server refuses, and «Отметить все прочитанными» is the one
          handler that applies the set WITHOUT this mode: it would clear not what is visible but
          the reader's whole scope. */}
      {banner ?? (
        <>
          {/* No queues on the phone: one list, «Все заявки» (customer remark 6). */}
          {!isMobile && <Segmented {...queue} />}
          {/* The same filter that selected the list goes along: the button clears exactly what is visible. */}
          <MarkAllChatReadButton filters={query} />
        </>
      )}
    </Space>
  );
}
