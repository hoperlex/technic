import { useEffect } from 'react';

/**
 * «(N) АВТО» in the browser tab while there is something unread for the person (ADR 0255).
 *
 * The tab is the one place a person who works in another window still sees the portal. The number
 * is the bell's — the count of requests, not of messages — so the tab, the bell and the menu badge
 * never say three different things.
 *
 * The base title is read at the moment the number appears and put back when it goes away, instead of
 * being assumed: the portal sets its title only in `index.html` today, and a screen that starts
 * naming its tab later must not be overwritten by a string remembered at start-up. The cost of this
 * way is the opposite case — a title changed WHILE a number is shown is overwritten on the next
 * change of the number — and it is accepted: nothing in the portal changes the title at all yet.
 */
export function useUnreadTabTitle(count: number): void {
  useEffect(() => {
    if (count <= 0 || typeof document === 'undefined') return undefined;
    const base = document.title;
    document.title = `(${count}) ${base}`;
    return () => {
      document.title = base;
    };
  }, [count]);
}
