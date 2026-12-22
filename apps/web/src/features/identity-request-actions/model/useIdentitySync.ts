import { useEffect, useState } from 'react';
import { App } from 'antd';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { identityRequestKeys, identityRequestsApi } from '@entities/identity-request';
import { userAccountKeys } from '@entities/user-account';
import { syncNoteOf } from './errors';
import { syncSummary } from './syncSummary';

export interface IdentitySyncController {
  /** «Проверить доступы»: the same pass as on opening, but it answers the person who pressed. */
  run: () => void;
  pending: boolean;
  /** A quiet explanation of a failed pass; `null` when the last one succeeded or none ran. */
  note: string | null;
}

/**
 * The pass over the su10 access group, run when the tab opens and by the button.
 *
 * A failure is a NOTE, not a toast or a window: the tab works without Keycloak, and the list below
 * the note is still valid — the pass changes nothing when it fails. Only a successful pass drops
 * the caches, because only it can have created, linked or withdrawn requests and links.
 *
 * The effect depends on `mutate`, never on the mutation object: the object is new on every state
 * change, and an effect that restarts the pass on each of them hangs the screen.
 */
export function useIdentitySync(): IdentitySyncController {
  const { message } = App.useApp();
  const qc = useQueryClient();
  const [note, setNote] = useState<string | null>(null);

  const sync = useMutation({
    mutationFn: (_options: { announce: boolean }) => identityRequestsApi.sync(),
    onSuccess: (result, { announce }) => {
      setNote(null);
      if (announce) message.success(syncSummary(result));
      void qc.invalidateQueries({ queryKey: identityRequestKeys.root });
      // A pass links accounts by address and revokes by D7, which the account cards show.
      void qc.invalidateQueries({ queryKey: userAccountKeys.root });
    },
    onError: (error) => setNote(syncNoteOf(error)),
  });

  const { mutate } = sync;
  useEffect(() => {
    mutate({ announce: false });
  }, [mutate]);

  return { run: () => mutate({ announce: true }), pending: sync.isPending, note };
}
