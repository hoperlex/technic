import { useState, type ReactNode } from 'react';
import { App } from 'antd';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { IdentityHoldDto, IdentityRequestDto } from '@technic/contracts';
import { identityRequestKeys, identityRequestsApi } from '@entities/identity-request';
import { userAccountKeys, withMailOutcome } from '@entities/user-account';
import { LinkIdentityModal } from '../ui/LinkIdentityModal';
import { identityRequestErrorMessage } from './errors';

/** The window «Привязать к существующему» is open for this request. */
interface Linking {
  request: IdentityRequestDto;
  /** The account the server named when «Создать пользователя» met a taken address. */
  preselectUserId: string | null;
  /** What the search starts with. */
  searchSeed: string;
}

export interface LinkFrom {
  /** The account the server named; chosen as soon as the search shows it. */
  preselectUserId?: string | null;
  /** What the picker's search starts with, so the holder of a taken address is the first line. */
  searchSeed?: string;
}

export interface IdentityRequestActionsController {
  /** The options come from a refused «Создать пользователя», which knows who holds the address. */
  openLink: (request: IdentityRequestDto, from?: LinkFrom) => void;
  reject: (request: IdentityRequestDto) => void;
  reopen: (request: IdentityRequestDto) => void;
  applyHold: (hold: IdentityHoldDto) => void;
  dismissHold: (hold: IdentityHoldDto) => void;
  /** A command is in flight: the buttons of every row wait, a repeated click sends nothing. */
  busy: boolean;
  node: ReactNode;
}

const LETTER = 'человеку отправлено письмо «Доступ открыт»';

/** The links the banner is about: only `held` ones need a decision. */
const heldLinks = (hold: IdentityHoldDto) => hold.links.filter((link) => link.state === 'held');

/** The decisions on one request and on the brake's held set (ADR 0266). */
export function useIdentityRequestActions(): IdentityRequestActionsController {
  const { message, modal } = App.useApp();
  const qc = useQueryClient();
  const [linking, setLinking] = useState<Linking | null>(null);

  /*
   * Every decision moves a row between filters and changes the badge, and linking, revoking and
   * unlinking change the account cards (`identity` block) behind the users registry. Both roots
   * go; a command that failed with a 409 drops them too — the list it was decided on is stale.
   */
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: identityRequestKeys.root });
    void qc.invalidateQueries({ queryKey: userAccountKeys.root });
  };
  const fail = (error: unknown) => {
    message.error(identityRequestErrorMessage(error));
    refresh();
  };

  const link = useMutation({
    mutationFn: ({ id, userId }: { id: string; userId: string }) =>
      identityRequestsApi.link(id, userId),
    onSuccess: ({ notified }) => {
      message.success(withMailOutcome('Заявка привязана к пользователю', notified, LETTER));
      setLinking(null);
      refresh();
    },
    onError: fail,
  });
  const reject = useMutation({
    mutationFn: (id: string) => identityRequestsApi.reject(id),
    onSuccess: () => {
      message.success('Заявка отклонена');
      refresh();
    },
    onError: fail,
  });
  const reopen = useMutation({
    mutationFn: (id: string) => identityRequestsApi.reopen(id),
    onSuccess: () => {
      message.success('Заявка снова ожидает решения');
      refresh();
    },
    onError: fail,
  });
  const applyHolds = useMutation({
    mutationFn: () => identityRequestsApi.applyHolds(),
    onSuccess: ({ count, released }) => {
      // `released`: the server read the group again, and these people are back — nothing to revoke.
      message.success(
        released > 0
          ? `Доступ отозван: ${count}. Сняты с удержания, так как человек вернулся в группу: ${released}`
          : `Доступ отозван: ${count}`,
      );
      refresh();
    },
    onError: fail,
  });
  const dismissHolds = useMutation({
    mutationFn: () => identityRequestsApi.dismissHolds(),
    onSuccess: ({ count }) => {
      message.success(`Доступ оставлен: ${count}`);
      refresh();
    },
    onError: fail,
  });

  const holdNames = (hold: IdentityHoldDto) => (
    <ul style={{ margin: '8px 0 0', paddingLeft: 20 }}>
      {heldLinks(hold).map((held) => (
        <li key={held.userId}>
          {held.fullName} ({held.email})
        </li>
      ))}
    </ul>
  );

  return {
    openLink: (request, from = {}) =>
      setLinking({
        request,
        preselectUserId: from.preselectUserId ?? null,
        searchSeed: from.searchSeed ?? '',
      }),
    reject: (request) =>
      modal.confirm({
        title: `Отклонить заявку: ${request.fullName}?`,
        content:
          'Заявка уйдёт в «Отклонённые» — оттуда её можно открыть заново. Человек остаётся в группе su10.',
        okText: 'Отклонить',
        okButtonProps: { danger: true },
        cancelText: 'Отмена',
        onOk: () => reject.mutateAsync(request.id),
      }),
    reopen: (request) => reopen.mutate(request.id),
    applyHold: (hold) =>
      modal.confirm({
        title: 'Применить отзыв доступа?',
        content: (
          <>
            У этих людей доступ снят в su10, но портал придержал отзыв. После применения их сеансы
            завершатся, а вход по паролю закроется, пока доступ не вернут.
            {holdNames(hold)}
          </>
        ),
        okText: 'Применить отзыв',
        okButtonProps: { danger: true },
        cancelText: 'Отмена',
        onOk: () => applyHolds.mutateAsync(),
      }),
    dismissHold: (hold) =>
      modal.confirm({
        title: 'Оставить доступ без отзыва?',
        content: (
          <>
            Отзыв не применится, и эти люди продолжат входить как раньше. Портал вернётся к ним,
            только когда состав группы su10 изменится снова.
            {holdNames(hold)}
          </>
        ),
        okText: 'Оставить доступ',
        cancelText: 'Отмена',
        onOk: () => dismissHolds.mutateAsync(),
      }),
    busy:
      link.isPending ||
      reject.isPending ||
      reopen.isPending ||
      applyHolds.isPending ||
      dismissHolds.isPending,
    node: (
      <LinkIdentityModal
        request={linking?.request ?? null}
        preselectUserId={linking?.preselectUserId ?? null}
        searchSeed={linking?.searchSeed ?? ''}
        confirmLoading={link.isPending}
        onCancel={() => setLinking(null)}
        onSubmit={(userId) => linking && link.mutate({ id: linking.request.id, userId })}
      />
    ),
  };
}
