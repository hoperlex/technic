import { useQuery } from '@tanstack/react-query';
import { serviceChatUnreadCountQuery } from '@entities/service-request';
import { useAuth } from '@entities/session';

/**
 * How often the number refreshes while the tab is visible (ADR 0255). Forty-five seconds is the
 * middle of the 30–60 s the owner accepted: a reply is seen within the minute, and the cost —
 * one cheap request per visible tab — stays within what the discussion window itself spends
 * (it polls its feed every 20 s while open).
 */
const UNREAD_POLL_MS = 45_000;

/**
 * The section's blue badge: how many requests carry unread messages addressed to ME (ADR 0141,
 * decision 5).
 *
 * Separate from the gold «waiting for me» badge and never added to it: «where I am waited on» and
 * «where I was written to» are different questions, and a sum answers neither and would lead into a
 * queue selected by the wrong filter.
 *
 * Asked only of those who can see requests themselves (`serviceRequests.read`, the same guard as
 * the route). The section is also opened by `officeEquipment.read`: a manager with only the
 * equipment fleet has no requests at all, and the counter would answer them with a refusal on every
 * entry. Same device as the neighbouring `useServiceWaitingCount`: not «show zero» but do not ask.
 *
 * Only the bright mark is counted: other people's conversation lives as a faded dot in the row and
 * stays out of the badge — otherwise it would burn forever for «Ведение», which sees every request
 * of the module.
 */
export function useServiceChatUnreadCount(): number {
  const { can } = useAuth();
  const { data } = useQuery({
    ...serviceChatUnreadCountQuery(),
    enabled: can('serviceRequests.read'),
    /*
     * query-freshness: exception — the bell is the person's only sign that someone wrote to them
     * while another section is open, and a count that waited for a tab return left messages unseen
     * for hours (the customer's «сообщения теряются», ADR 0255); the poll is the one deliberate
     * break of the SIGNAL profile, and the quality budget names it.
     */
    refetchInterval: UNREAD_POLL_MS,
    // Stated, though it is the library default: a hidden tab asks nothing — the return to it
    // refetches by the SIGNAL profile's own focus rule, so nothing is lost by staying silent.
    refetchIntervalInBackground: false,
  });
  return data?.count ?? 0;
}
