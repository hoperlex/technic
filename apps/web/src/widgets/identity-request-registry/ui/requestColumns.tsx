import { Button, Space } from 'antd';
import type { IdentityRequestDto } from '@technic/contracts';
import { actionsColumn, textColumn, type ActionSheetItem } from '@shared/ui';
import { decisionText, hintsCell, loginsCell, nameCell, originTag } from './requestPresentation';

interface Options {
  actionsFor: (request: IdentityRequestDto) => ActionSheetItem[];
  /** A command is in flight: the row buttons wait, so a repeated click sends nothing. */
  busy: boolean;
}

/** Columns of «Заявки на доступ»: no sorting or header search — the list is one short page. */
export function identityRequestColumns({ actionsFor, busy }: Options) {
  const plain = { sortable: false, searchable: false } as const;
  return [
    textColumn<IdentityRequestDto>({
      key: 'fullName',
      title: 'ФИО',
      dataIndex: 'fullName',
      width: 220,
      ...plain,
      render: (_value, request) => nameCell(request),
    }),
    textColumn<IdentityRequestDto>({
      key: 'email',
      title: 'Почта',
      dataIndex: 'email',
      width: 220,
      ...plain,
    }),
    textColumn<IdentityRequestDto>({
      key: 'origin',
      title: 'Источник',
      dataIndex: 'origin',
      width: 120,
      ...plain,
      render: (_value, request) => originTag(request),
    }),
    textColumn<IdentityRequestDto>({
      key: 'logins',
      title: 'Входы',
      dataIndex: 'lastSeenAt',
      width: 190,
      ...plain,
      render: (_value, request) => loginsCell(request),
    }),
    textColumn<IdentityRequestDto>({
      key: 'hints',
      title: 'Похожие пользователи',
      dataIndex: 'hints',
      ...plain,
      render: (_value, request) => hintsCell(request),
    }),
    textColumn<IdentityRequestDto>({
      key: 'decision',
      title: 'Решение',
      dataIndex: 'status',
      width: 240,
      ...plain,
      render: (_value, request) => decisionText(request) || '—',
    }),
    actionsColumn<IdentityRequestDto>(
      (request) => (
        <Space size={[4, 4]} wrap>
          {actionsFor(request).map((action) => (
            <Button
              key={action.key}
              size="small"
              type={action.primary ? 'primary' : 'default'}
              danger={action.danger}
              disabled={busy}
              onClick={action.onClick}
            >
              {action.label}
            </Button>
          ))}
        </Space>
      ),
      260,
    ),
  ];
}
