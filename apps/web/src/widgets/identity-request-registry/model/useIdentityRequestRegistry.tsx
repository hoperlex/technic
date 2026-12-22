import { Suspense, useState, type ComponentType, type ReactNode } from 'react';
import { App } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { IdentityRequestDto, IdentityRequestFilter } from '@technic/contracts';
import {
  identityRequestKeys,
  identityRequestListQuery,
  identityRequestsApi,
} from '@entities/identity-request';
import { userAccountKeys } from '@entities/user-account';
import {
  identityEmailTakenUserId,
  isIdentityEmailTaken,
  useIdentityRequestActions,
  useIdentitySync,
} from '@features/identity-request-actions';
import type { IdentityUnlinkTarget } from '@features/identity-unlink';
import type { RequestCreateSource } from '@features/user-account-editor';
import type { ActionSheetItem } from '@shared/ui';

/**
 * The account form as the tab's page supplies it. The widget does not import the form: it is the
 * heaviest part of the administration page, and the accounts tab already carries it — a second
 * static importer would turn it into a chunk shared by two tabs, at a cost in the first screen of
 * the accounts tab. The page hands in a component that loads the accounts tab's own chunk on first
 * use (`pages/admin/RequestAccountCreator.tsx`).
 */
export type AccountCreator = ComponentType<{ source: RequestCreateSource }>;

/** The confirmation of «Отвязать» as the page supplies it, for the same reason as the form. */
export type UnlinkConfirm = ComponentType<{ target: IdentityUnlinkTarget }>;

export interface RegistryParts {
  AccountCreator: AccountCreator;
  UnlinkConfirm: UnlinkConfirm;
}

/** The list is one short page: the server sends it whole, and the table pages it locally. */
export const PAGE_SIZE = 25;

/**
 * State and commands of the «Заявки на доступ» tab: the filter, the list, the sync run on opening,
 * and the actions each row offers.
 *
 * «Создать пользователя» is the ordinary account form (`@features/user-account-editor`) opened on
 * the request's endpoint; a taken address ends in an OFFER of «Привязать к существующему», because
 * that is the only way forward for that person.
 */
export function useIdentityRequestRegistry({ AccountCreator, UnlinkConfirm }: RegistryParts) {
  const { modal } = App.useApp();
  const qc = useQueryClient();
  const [status, setStatus] = useState<IdentityRequestFilter>('pending');
  const [page, setPage] = useState(1);
  const list = useQuery(identityRequestListQuery(status));
  const requests = list.data?.items ?? [];

  const sync = useIdentitySync();
  const actions = useIdentityRequestActions();
  // Like the form, the confirmation is mounted afresh for each press and asks on mounting.
  const [unlinking, setUnlinking] = useState<{
    target: IdentityUnlinkTarget;
    count: number;
  } | null>(null);
  // The form is mounted afresh for every «Создать пользователя» (the counter is its key): it opens
  // itself on mounting, and a closed one stays mounted and idle until the next press.
  const [creation, setCreation] = useState<{ source: RequestCreateSource; count: number } | null>(
    null,
  );

  /** A taken address is not a failure to retry but a fork: link the request to the holder. */
  const offerLink = (request: IdentityRequestDto, error: unknown): boolean => {
    if (!isIdentityEmailTaken(error)) return false;
    modal.confirm({
      title: 'Этот адрес уже занят',
      content: `Учётная запись с адресом ${request.email} уже есть. Новую с тем же адресом завести нельзя — привяжите заявку к существующей.`,
      okText: 'Привязать к существующему',
      cancelText: 'Закрыть',
      onOk: () =>
        actions.openLink(request, {
          preselectUserId: identityEmailTakenUserId(error),
          searchSeed: request.email,
        }),
    });
    return true;
  };

  /**
   * The account form on this request's endpoint. Whatever the answer, the request and the accounts
   * are read again afterwards: a refusal («already decided») is also news about the list.
   */
  const createFor = (request: IdentityRequestDto) =>
    setCreation((previous) => ({
      count: (previous?.count ?? 0) + 1,
      source: {
        email: request.email,
        fullName: request.fullName,
        submit: async (body) => {
          try {
            return await identityRequestsApi.createUser(request.id, body);
          } finally {
            void qc.invalidateQueries({ queryKey: identityRequestKeys.root });
            void qc.invalidateQueries({ queryKey: userAccountKeys.root });
          }
        },
        handleRefusal: (error) => offerLink(request, error),
      },
    }));

  const creator: ReactNode = (
    <Suspense fallback={null}>
      {creation ? <AccountCreator key={creation.count} source={creation.source} /> : null}
      {unlinking ? <UnlinkConfirm key={unlinking.count} target={unlinking.target} /> : null}
    </Suspense>
  );

  const actionsFor = (request: IdentityRequestDto): ActionSheetItem[] => {
    if (request.status === 'pending') {
      return [
        {
          key: 'create',
          label: 'Создать пользователя',
          primary: true,
          onClick: () => createFor(request),
        },
        {
          key: 'link',
          label: 'Привязать к существующему',
          onClick: () => actions.openLink(request),
        },
        {
          key: 'reject',
          label: 'Отклонить',
          danger: true,
          onClick: () => actions.reject(request),
        },
      ];
    }
    if (request.status === 'rejected') {
      return [{ key: 'reopen', label: 'Открыть заново', onClick: () => actions.reopen(request) }];
    }
    // A link of any origin can be undone (D13), and the same call serves a wrong automatic link.
    if (request.linkedUser) {
      const account = request.linkedUser;
      return [
        {
          key: 'unlink',
          label: 'Отвязать',
          danger: true,
          onClick: () =>
            setUnlinking((previous) => ({
              count: (previous?.count ?? 0) + 1,
              target: {
                id: account.id,
                name: account.fullName,
                // su10 revoked the access of this account: «Отвязать» gives its password back (D13).
                accessRevoked: request.linkedAccessRevokedAt !== null,
              },
            })),
        },
      ];
    }
    return [];
  };

  const selectStatus = (next: IdentityRequestFilter) => {
    setStatus(next);
    setPage(1);
  };

  return {
    actions,
    actionsFor,
    busy: actions.busy,
    creator,
    isLoading: list.isLoading,
    isError: list.isError,
    hold: list.data?.hold ?? null,
    page,
    pageRows: requests.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
    selectStatus,
    setPage,
    status,
    sync,
    total: requests.length,
  };
}

export type IdentityRequestRegistryModel = ReturnType<typeof useIdentityRequestRegistry>;
