import { useEffect, useState, type ReactNode } from 'react';
import { Form, Select, Space, Tag, Typography } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { roleLabels, type IdentityRequestDto, type UserAccountDto } from '@technic/contracts';
import { userAccountKeys, usersApi } from '@entities/user-account';
import { PAGE_SIZE_OPTIONS } from '@shared/config';
import { FormModal } from '@shared/ui';
import { IdentityUserHint } from './IdentityUserHint';

interface Props {
  /** The request being linked; `null` closes the window. */
  request: IdentityRequestDto | null;
  /** The account the server named when the address was taken: chosen as soon as the search shows it. */
  preselectUserId: string | null;
  /** What the search starts with: the address that was taken, so the holder is the first line. */
  searchSeed: string;
  confirmLoading: boolean;
  onCancel: () => void;
  onSubmit: (userId: string) => void;
}

interface UserOption {
  value: string;
  /** The line of the open list. */
  label: ReactNode;
  /** Plain text for the closed select (`optionLabelProp`): a rich label would not fit its box. */
  title: string;
  disabled: boolean;
}

const fromAccount = (user: UserAccountDto): UserOption => ({
  value: user.id,
  title: `${user.fullName} (${user.email})`,
  disabled: user.identity !== null,
  label: (
    <Space size={[6, 2]} wrap>
      <span>{user.fullName}</span>
      <span style={{ color: 'rgba(0,0,0,.45)' }}>
        {user.email}
        {user.role ? ` · ${roleLabels[user.role]}` : ''}
      </span>
      {/* An account linked to another su10 person is not a candidate: the server refuses it, and
          the picker says why instead of letting the administrator find out from the refusal. */}
      {user.identity ? <Tag>уже связан с единым входом</Tag> : null}
    </Space>
  ),
});

/**
 * «Привязать к существующему»: pick the account the su10 person already has in the portal.
 *
 * Without a typed term the list is the request's «похожие пользователи» — those are the likely
 * answer and carry role and last sign-in, which is how namesakes are told apart. A typed term
 * searches all accounts, because the person may be registered under another name or address.
 */
export function LinkIdentityModal({
  request,
  preselectUserId,
  searchSeed,
  confirmLoading,
  onCancel,
  onSubmit,
}: Props) {
  const [form] = Form.useForm<{ userId?: string }>();
  const [search, setSearch] = useState('');
  const term = search.trim();
  // The accounts matching the typed term, read through the account list with its own filter: a
  // picker cannot hold the whole directory, and two characters are the least that narrows it.
  // The page is the smallest size the list contract accepts: any other number is refused with a
  // 400, and the picker then said «Никого не найдено» for every term.
  const searchParams = {
    page: 1,
    pageSize: PAGE_SIZE_OPTIONS[0],
    search: term,
    sortBy: 'fullName',
    sortOrder: 'asc',
  };
  const {
    data: found,
    isFetching,
    isError,
  } = useQuery({
    queryKey: userAccountKeys.list(searchParams),
    queryFn: () => usersApi.list(searchParams),
    enabled: term.length >= 2,
  });

  useEffect(() => {
    if (!request) return;
    form.resetFields();
    form.setFieldsValue({ userId: preselectUserId ?? undefined });
    setSearch(searchSeed);
  }, [request, preselectUserId, searchSeed, form]);

  const options: UserOption[] =
    term.length >= 2
      ? (found?.items ?? []).map(fromAccount)
      : (request?.hints ?? []).map((hint) => ({
          value: hint.userId,
          title: `${hint.fullName} (${hint.email})`,
          disabled: false,
          label: <IdentityUserHint hint={hint} />,
        }));

  return (
    <FormModal
      title="Привязать к существующему пользователю"
      open={request !== null}
      onCancel={onCancel}
      onSubmit={() => form.submit()}
      confirmLoading={confirmLoading}
      okText="Привязать"
      width={560}
    >
      <Typography.Paragraph type="secondary">
        {request ? `${request.fullName}, ${request.email}. ` : ''}
        Учётка человека останется как есть: пароль, роль и адрес не меняются, а вход через su10
        откроется.
      </Typography.Paragraph>
      <Form form={form} layout="vertical" onFinish={({ userId }) => userId && onSubmit(userId)}>
        <Form.Item
          name="userId"
          label="Пользователь"
          rules={[{ required: true, message: 'Выберите пользователя' }]}
          extra={
            term.length >= 2
              ? undefined
              : 'Показаны похожие пользователи; чтобы найти другого, введите имя или адрес'
          }
        >
          <Select<string, UserOption>
            // The server searches: a local filter would cut what it has already found.
            showSearch={{ filterOption: false, searchValue: search, onSearch: setSearch }}
            options={options}
            optionLabelProp="title"
            loading={term.length >= 2 && isFetching}
            placeholder="Имя или адрес почты"
            // A failed search must not read as «nobody»: that is how a refused page size hid
            // every account from the administrator.
            notFoundContent={
              term.length < 2
                ? 'Похожих нет — введите имя'
                : isError
                  ? 'Поиск не удался — попробуйте ещё раз'
                  : 'Никого не найдено'
            }
          />
        </Form.Item>
      </Form>
    </FormModal>
  );
}
