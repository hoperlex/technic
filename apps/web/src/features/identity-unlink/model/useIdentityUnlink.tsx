import { App } from 'antd';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { identityRequestKeys, identityRequestsApi } from '@entities/identity-request';
import { userAccountKeys } from '@entities/user-account';
import { errorMessage } from '@shared/lib';

/** The account the administrator is about to unlink, as the confirmation names it. */
export interface IdentityUnlinkTarget {
  id: string;
  /** The name the administrator knows the person by: it is in the title of the confirmation. */
  name: string;
  /** su10 revoked the access: the same action is then «Снять блокировку единого входа» (D13). */
  accessRevoked: boolean;
}

export interface IdentityUnlinkController {
  confirm: (target: IdentityUnlinkTarget) => void;
  pending: boolean;
}

/**
 * Unlink an account from the su10 single sign-on, after a confirmation that names the consequence.
 *
 * One action under three names — «Отвязать» in the users registry, «Отвязать» on an auto-linked
 * request and «Снять блокировку единого входа» on a revoked account (D13) — because the server does
 * one thing: the account becomes password-only. It is a hook, not three buttons with their own
 * mutations, so the text of the consequence and the list of caches it drops cannot drift apart.
 *
 * It drops both roots: the account card carries the link block, and the request returns to
 * «Ожидают» with the badge changing.
 */
export function useIdentityUnlink(): IdentityUnlinkController {
  const { message, modal } = App.useApp();
  const qc = useQueryClient();

  const unlink = useMutation({
    mutationFn: (id: string) => identityRequestsApi.unlinkUser(id),
    onSuccess: () => {
      message.success('Связь с единым входом снята');
      void qc.invalidateQueries({ queryKey: userAccountKeys.root });
      void qc.invalidateQueries({ queryKey: identityRequestKeys.root });
    },
    onError: (error) => message.error(errorMessage(error)),
  });

  const confirm = (target: IdentityUnlinkTarget) =>
    modal.confirm({
      title: target.accessRevoked
        ? `Снять блокировку единого входа: ${target.name}?`
        : `Отвязать от единого входа: ${target.name}?`,
      content: (
        <>
          <p>
            {target.accessRevoked
              ? 'Доступ в su10 отозван, поэтому вход по паролю закрыт. После снятия блокировки пароль снова заработает.'
              : 'Сеансы учётной записи завершатся.'}
          </p>
          <p>
            Учётка станет обычной — только с паролем: вход через su10 для неё не откроется, пока
            заявку не привяжут заново. Сама сверка заново эту учётку по адресу не привяжет.
          </p>
        </>
      ),
      okText: target.accessRevoked ? 'Снять блокировку' : 'Отвязать',
      okButtonProps: { danger: true },
      cancelText: 'Отмена',
      onOk: () => unlink.mutateAsync(target.id),
    });

  return { confirm, pending: unlink.isPending };
}
