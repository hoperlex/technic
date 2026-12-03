import { useState } from 'react';
import { App, Badge, Button, Empty, Popover, Spin, Typography } from 'antd';
import { BellOutlined, CheckOutlined } from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { SERVICE_CHAT_UNREAD_LIST_LIMIT, type ServiceChatUnreadItemDto } from '@technic/contracts';
import {
  serviceChatUnreadListQuery,
  serviceRequestKeys,
  serviceRequestsApi,
} from '@entities/service-request';
import { officeEquipmentKeys } from '@entities/office-equipment';
import { errorMessage, formatDateTime } from '@shared/lib';
import { useUnreadTabTitle } from '../model/useUnreadTabTitle';

/**
 * `sider` opens beside the sidebar over the content; `appbar` drops down from the phone's top bar
 * and is a 44 px touch target like the account button next to it.
 */
type Placement = 'sider' | 'appbar';

/** Opens the request's card with the discussion expanded — the address the portal keeps for it. */
const requestChatAddress = (requestId: string): string =>
  `/office-equipment?tab=requests&open=${encodeURIComponent(requestId)}&chat=1`;

function BellRow({
  item,
  onOpen,
}: {
  item: ServiceChatUnreadItemDto;
  onOpen: (item: ServiceChatUnreadItemDto) => void;
}) {
  return (
    <button type="button" className="chat-bell__row" onClick={() => onOpen(item)}>
      <span className="chat-bell__row-title">
        <strong>{item.displayNumber}</strong> · {item.subject}
      </span>
      <Typography.Text type="secondary" className="chat-bell__row-meta">
        Новых: {item.unread} · {formatDateTime(item.lastMessageAt)}
      </Typography.Text>
    </button>
  );
}

/**
 * The dropdown's body. It exists only while the dropdown is open (`destroyOnHidden` below), and that
 * is what makes «the list loads on open» true without a flag: the query is created by the mount.
 */
function BellPanel({ count, onClose }: { count: number; onClose: () => void }) {
  const { message } = App.useApp();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const list = useQuery(serviceChatUnreadListQuery());

  const readAll = useMutation({
    // `addressedToMe`: clear what the bell's number counts — the requests with an unread message
    // addressed to the person, not only the rows this dropdown shows (it is capped) and not the
    // whole visible scope, which also holds the faded dots (ADR 0141 §3.4, ADR 0255).
    mutationFn: () => serviceRequestsApi.markAllChatRead({ addressedToMe: true }),
    onSuccess: (result) => {
      message.success(
        result.count > 0
          ? `Отмечено прочитанными заявок: ${result.count}`
          : 'Непрочитанного не было',
      );
      // The same two roots every request mutation drops (`useServiceChatInvalidate`): the root of
      // requests covers the counter, this list, the lists' marks and the cards; a unit's card builds
      // its repairs from requests on the fly.
      void qc.invalidateQueries({ queryKey: serviceRequestKeys.root });
      void qc.invalidateQueries({ queryKey: officeEquipmentKeys.root });
      onClose();
    },
    onError: (e) => message.error(errorMessage(e)),
  });

  const open = (item: ServiceChatUnreadItemDto) => {
    onClose();
    navigate(requestChatAddress(item.requestId));
  };

  const items = list.data?.items ?? [];

  return (
    <div className="chat-bell__panel">
      {list.isPending ? (
        <div className="chat-bell__state">
          <Spin size="small" />
        </div>
      ) : list.isError ? (
        <div className="chat-bell__state">
          <Typography.Text type="danger">Не удалось загрузить список</Typography.Text>
          <Button size="small" onClick={() => void list.refetch()}>
            Повторить
          </Button>
        </div>
      ) : items.length === 0 ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="Непрочитанного нет" />
      ) : (
        <div className="chat-bell__rows">
          {items.map((item) => (
            <BellRow key={item.requestId} item={item} onOpen={open} />
          ))}
        </div>
      )}
      {/* The number on the bell counts requests and the list is capped, so the panel says when it
          shows only the latest ones: the rest are in the list of requests, behind the badge. Only
          a FULL list can be a cut one: the number may be up to one poll older than the list, and a
          short list under a larger number is that skew, not a cap — saying «latest 1 of 3» there
          would state a cut that never happened. */}
      {items.length === SERVICE_CHAT_UNREAD_LIST_LIMIT && count > items.length && (
        <Typography.Text type="secondary" className="chat-bell__more">
          Показаны последние {items.length} из {count}
        </Typography.Text>
      )}
      <Button
        block
        icon={<CheckOutlined />}
        loading={readAll.isPending}
        disabled={items.length === 0 && count === 0}
        onClick={() => readAll.mutate()}
      >
        Прочитать всё
      </Button>
    </div>
  );
}

/**
 * The bell with the number of requests that carry unread messages addressed to the person
 * (ADR 0255). The number arrives from the shell — the same figure the menu badge shows — and the
 * rows are asked for only when the dropdown is opened.
 *
 * Placed once per layout: in the sidebar's logo row on the desktop (collapsed and expanded) and in
 * the top bar on the phone, never both — which is also why the tab title lives here and not in a
 * place that would have to deduplicate.
 */
export function ServiceChatBell({ count, placement }: { count: number; placement: Placement }) {
  const [open, setOpen] = useState(false);
  const qc = useQueryClient();
  useUnreadTabTitle(count);

  const onOpenChange = (next: boolean) => {
    setOpen(next);
    // The list is read fresh on every open, but the number is the poll's and may be 45 s old: left
    // alone, the panel could say «Непрочитанного нет» under a lit badge, or show a list longer than
    // the number above it. Asking the counter together with the list brings the two answers to the
    // same moment, and the shell's badge moves with it.
    if (next) void qc.invalidateQueries({ queryKey: serviceRequestKeys.chatUnreadCount() });
  };

  return (
    <Popover
      trigger="click"
      open={open}
      onOpenChange={onOpenChange}
      placement={placement === 'appbar' ? 'bottomRight' : 'rightTop'}
      arrow={false}
      destroyOnHidden
      title="Вам написали"
      content={<BellPanel count={count} onClose={() => setOpen(false)} />}
    >
      <button
        type="button"
        className={`chat-bell${placement === 'appbar' ? ' chat-bell--touch' : ''}`}
        aria-label={count > 0 ? `Обсуждения: непрочитанных ${count}` : 'Обсуждения'}
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        <Badge count={count} size="small" color="blue" offset={[-2, 2]}>
          <BellOutlined className="chat-bell__icon" />
        </Badge>
      </button>
    </Popover>
  );
}
