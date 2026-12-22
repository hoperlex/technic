import { useEffect, useRef } from 'react';
import { useUserAccountEditor, type RequestCreateSource } from '@features/user-account-editor';

/**
 * The account form opened FOR an access request (ADR 0266): the accounts tab's own editor, mounted
 * by the requests tab when «Создать пользователя» is pressed. It opens itself once, on mounting; the
 * tab keys it per press.
 *
 * It lives in the accounts tab's chunk, not the requests tab's (`UsersTab.tsx` re-exports it, and
 * the requests tab imports it through that module): the editor is the heavy part of the page, and a
 * second tab importing it statically makes it a chunk shared by two tabs, which cost the accounts
 * tab several kilobytes of its first screen.
 */
export function RequestAccountCreator({ source }: { source: RequestCreateSource }) {
  const editor = useUserAccountEditor();
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    editor.actions.createFromRequest(source);
    // Once per mounting: the tab remounts the component for a new press, with a new source.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return editor.node;
}
