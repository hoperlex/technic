import { DeferredSearchInput } from '@shared/ui';

/**
 * The request number search of the office's mechanization tabs, the `search` slot of their strip.
 *
 * In the strip and not among the sheet's filters: «МХ-42» is typed by someone arriving from a
 * conversation — a one-off question to the list, not a slice to work in.
 */
export function MechNumberSearch({
  text,
  onChange,
}: {
  text: string;
  onChange: (raw: string) => void;
}) {
  return (
    <DeferredSearchInput
      style={{ width: 160 }}
      allowClear
      placeholder="Поиск по № заявки"
      value={text}
      onChange={(value) => onChange(value ?? '')}
    />
  );
}
