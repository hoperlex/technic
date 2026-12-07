/**
 * The desktop filter strip drawn from the same descriptors the phone sheet reads (ADR 0030, FSD
 * plan §3.3). The descriptor types stay in shared/ui (`listControls`), next to the sheet.
 *
 * A slice of its own rather than a member of shared/ui (ADR 0262, decision 1): everything the
 * shared/ui index re-exports is reachable from the entry, so the renderer shipped in the first
 * screen of every route (+427 B gzip) while only list screens draw it. Here it lands in a chunk the
 * list sections share. A lazy wrapper inside shared/ui was measured and rejected: its dynamic
 * import from the entry made Rolldown split the antd code the entry already holds, +4.3 KB on
 * every route. Pages and widgets import the strip through this entry.
 */
export { FilterBar } from './ui/FilterBar';
