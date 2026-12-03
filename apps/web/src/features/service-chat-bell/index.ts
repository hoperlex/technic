/**
 * The bell of the discussions (ADR 0255): the portal's one answer to «where did they write to me»
 * that does not wait for the person to open the office-equipment section.
 *
 * A scenario, not an entity. The slice owns what is only true of the bell — a row of the dropdown
 * opens the request with its discussion, «Прочитать всё» reads the same scope as the list's button
 * without a filter, the tab title carries the number. It owns neither the number (the shell asks the
 * counter once and hands it over, so the menu badge and the bell are one figure) nor the rule of
 * who is addressed (the server decides, the list is read from the same predicate as the counter).
 */
export { ServiceChatBell } from './ui/ServiceChatBell';
