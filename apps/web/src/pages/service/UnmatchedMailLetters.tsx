import { useEffect, useRef, useState } from 'react';
import { App, Button, Empty, Space, Spin, Table, Tag, Typography } from 'antd';
import type { TableColumnsType } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  serviceReplyMailReasonLabels,
  type ServiceReplyMailLetterRowDto,
} from '@technic/contracts';
import { serviceReplyMailKeys, unmatchedMailListQuery } from '@entities/service-reply-mail';
import { MailLetterModal, useDiscardMailLetter } from '@features/service-reply-mail-review';
import { useServiceChatInvalidate } from '@features/service-chat';
import { PageTableLayout, useActiveTabKey } from '@shared/ui';
import { formatDateTime } from '@shared/lib';

/**
 * The tab «Нераспознанные письма» of the office-equipment module (ADR 0258, the list section):
 * replies by mail that the intake could not place in a discussion, for the administrator and the
 * holder of «Ведение» to attach to a request or throw away. The tab itself is registered by the
 * module page, which asks the same contracts predicate the server asks.
 *
 * NEWEST FIRST, in numbered pages. Unlike the device mailbox's queue (oldest first, by cursor) a
 * reply here is somebody's answer to a request, and the question of the person opening the tab is
 * «what came in»; the list is short and nobody inserts into its middle.
 *
 * The page says nothing about the intake being on: it shows what is on the list, and the empty list
 * is «nothing waits», not «the mailbox is healthy».
 */

export const LETTERS_EMPTY_TEXT = 'Нераспознанных писем нет';
const PAGE_SIZE = 50;

export function UnmatchedMailLetters() {
  const { modal } = App.useApp();
  const [page, setPage] = useState(1);
  const [openId, setOpenId] = useState<string | null>(null);
  const discard = useDiscardMailLetter();
  // A message in a request's discussion makes the chat's own set of queries stale — the feed, the
  // lists, the unread badge, the equipment card. The chat owns that list; this page composes the two.
  const invalidateChat = useServiceChatInvalidate();
  /** Whose discard is in flight: a shared flag would spin every row's button at once. */
  const [busyId, setBusyId] = useState<string | null>(null);

  const { data, isLoading } = useQuery(unmatchedMailListQuery(page, PAGE_SIZE));

  // Hidden tabs stay mounted, so coming back would show the list as it was left. The section refreshes
  // the requests' queries when the tab is switched (`PageTabs` takes one key, the requests'); the
  // letters have a root of their own, refreshed here — in this lazy file, and not in the module page
  // that the other streams edit. The first activation is the mount's own fetch.
  const qc = useQueryClient();
  const active = useActiveTabKey() === 'letters';
  const visited = useRef(false);
  useEffect(() => {
    if (active && visited.current) {
      void qc.invalidateQueries({ queryKey: serviceReplyMailKeys.root });
    }
    if (active) visited.current = true;
  }, [active, qc]);
  const items = data?.items ?? [];
  // The last letter of the last page was decided: step back instead of showing «no letters» over a
  // list that still has earlier pages.
  useEffect(() => {
    if (data && data.items.length === 0 && page > 1) setPage(page - 1);
  }, [data, page]);

  const onDiscard = (row: ServiceReplyMailLetterRowDto) =>
    modal.confirm({
      title: 'Отбросить письмо?',
      content: 'Письмо уйдёт из списка и в заявку не попадёт. Вернуть его в список нельзя.',
      okText: 'Отбросить',
      okButtonProps: { danger: true },
      cancelText: 'Отмена',
      onOk: async () => {
        setBusyId(row.id);
        try {
          await discard.mutateAsync({ id: row.id, note: '' });
        } catch {
          // The failure is told by the mutation's own message.
        } finally {
          setBusyId((current) => (current === row.id ? null : current));
        }
      },
    });

  const columns: TableColumnsType<ServiceReplyMailLetterRowDto> = [
    {
      title: 'Принято',
      dataIndex: 'receivedAt',
      width: 150,
      render: (_: string, row) => formatDateTime(row.receivedAt),
    },
    {
      title: 'Письмо',
      dataIndex: 'subject',
      render: (_: string, row) => (
        <>
          <div>{row.subject || 'без темы'}</div>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {row.fromName ? `${row.fromName} <${row.fromAddress}>` : row.fromAddress}
          </Typography.Text>
          {row.preview ? (
            <div style={{ fontSize: 12, marginTop: 2 }}>
              {row.preview}
              {row.preview.length >= 240 ? '…' : ''}
            </div>
          ) : null}
        </>
      ),
    },
    {
      title: 'Почему не распознано',
      dataIndex: 'reason',
      width: 240,
      render: (_: string, row) => (
        <>
          <Tag>{serviceReplyMailReasonLabels[row.reason]}</Tag>
          {!row.attachable ? (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {row.rawAvailable
                ? 'письмо не удалось прочитать — только отбросить'
                : 'исходного письма уже нет — только отбросить'}
            </Typography.Text>
          ) : null}
        </>
      ),
    },
    {
      title: 'Вложений',
      dataIndex: 'attachmentCount',
      width: 90,
      align: 'center',
    },
    {
      title: '',
      dataIndex: 'id',
      width: 190,
      render: (_: string, row) => (
        <Space size={4} wrap>
          <Button size="small" type="link" onClick={() => setOpenId(row.id)}>
            Открыть
          </Button>
          <Button
            size="small"
            type="link"
            danger
            loading={busyId === row.id && discard.isPending}
            onClick={() => onDiscard(row)}
          >
            Отбросить
          </Button>
        </Space>
      ),
    },
  ];

  return (
    <>
      <PageTableLayout>
        <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
          Письма, которые портал не смог отнести к заявке. Откройте письмо и привяжите его к заявке
          по номеру или отбросьте.
        </Typography.Paragraph>
        {isLoading ? (
          <Spin size="small" />
        ) : items.length === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={LETTERS_EMPTY_TEXT} />
        ) : (
          <Table<ServiceReplyMailLetterRowDto>
            size="small"
            rowKey="id"
            columns={columns}
            dataSource={items}
            pagination={{
              current: page,
              pageSize: PAGE_SIZE,
              total: data?.total ?? 0,
              showSizeChanger: false,
              hideOnSinglePage: true,
              onChange: setPage,
            }}
          />
        )}
      </PageTableLayout>

      <MailLetterModal
        letterId={openId}
        onClose={() => setOpenId(null)}
        onAttached={(result) => invalidateChat(result.requestId)}
      />
    </>
  );
}
