import { useEffect, useRef } from 'react';
import { useIdentityUnlink, type IdentityUnlinkTarget } from '@features/identity-unlink';

/**
 * «Отвязать» on an access request: the accounts tab's own confirmation, mounted by the requests tab
 * when the button is pressed. It asks once, on mounting, and the tab keys it per press.
 *
 * Here for the reason `RequestAccountCreator` is: a hook imported by both tabs becomes a chunk shared
 * by both, and the accounts tab pays for the chunk in its first screen; through `UsersTab.tsx` it
 * stays inside that tab's chunk.
 */
export function IdentityUnlinkConfirm({ target }: { target: IdentityUnlinkTarget }) {
  const unlink = useIdentityUnlink();
  const asked = useRef(false);
  useEffect(() => {
    if (asked.current) return;
    asked.current = true;
    unlink.confirm(target);
    // Once per mounting: a new press mounts a new component with its own target.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return null;
}
