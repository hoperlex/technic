import { useEffect } from 'react';
import { useSearchParams } from 'react-router';
import type { ServiceRequestDto } from '@technic/contracts';

/**
 * The two effects that tie the windows of the open card to its lifetime and its address. They
 * stand together because both answer one question — what the card's own set of windows
 * (`cardActions`, ADR 0140) does when the card appears or goes away — and `RequestsTab` has
 * no other reason to know about the `chat` parameter.
 */
export function useServiceCardWindows({
  active,
  shown,
  openChat,
  closeModals,
}: {
  /** The requests tab is the visible one: the shell keeps hidden tabs mounted, and the address belongs to the visible. */
  active: boolean;
  shown: ServiceRequestDto | null;
  openChat: (request: ServiceRequestDto) => void;
  closeModals: () => void;
}) {
  /*
   * `?open=<id>&chat=1` — the card with the discussion expanded (§3.7). It was introduced not for
   * today's portal but for tomorrow's «go to the discussion» mail: the address has to exist before
   * the link, or the first such mail would require a portal release.
   *
   * The window is opened by the CARD's set (ADR 0140) — the card is open here, and outside it the
   * correspondence would go under it. The parameter is removed after opening: left in place, it
   * would throw the window up again on every close — the person closed the correspondence, and
   * the address asks to open it.
   */
  const [searchParams, setSearchParams] = useSearchParams();
  const chatRequested = active && searchParams.get('chat') === '1';
  useEffect(() => {
    if (!chatRequested || !shown) return;
    openChat(shown);
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('chat');
        return next;
      },
      { replace: true },
    );
  }, [chatRequested, shown, openChat, setSearchParams]);

  /*
   * The card closed — its windows go out too (ADR 0140). A card is closed not only by its own
   * buttons: the browser's «Back» removes `?open=…`, and on the phone the same gesture closes the
   * full-screen sheet. The window's element leaves together with the card's children, but an armed
   * target would stay in the set — and the next opening of the same request would throw the window
   * up by itself, without a press and with a revision that has gone stale by then. The list needs
   * no such cleanup: its windows are not subordinate to the card.
   */
  useEffect(() => {
    if (!shown) closeModals();
  }, [shown, closeModals]);
}
