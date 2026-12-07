import { describe, expect, it } from 'vitest';
import { isMailingAddressable, PERMISSIONS } from '@technic/contracts';
import { PERMISSION_MODULE_GROUPS } from '@entities/grant';

/**
 * The permissions the mailing form offers as addresses (ADR 0111) — the whole dictionary, with one
 * exception (owner decision of 07.12.2026, O16): the executor's narrow directory read, which one
 * click would turn into "every external executor account". The picker renders exactly
 * `PERMISSION_MODULE_GROUPS`, and the list asks the contracts predicate the server refuses a
 * schedule by, so the form never offers what the server will not save.
 */
describe('адреса рассылки в форме', () => {
  const offered = PERMISSION_MODULE_GROUPS.flatMap((group) => group.permissions);

  it('узкое чтение справочников не предлагается', () => {
    expect(offered).not.toContain('directories.readLimited');
  });

  it('всё остальное из словаря — предлагается, и каждое один раз', () => {
    expect([...offered].sort()).toEqual(PERMISSIONS.filter(isMailingAddressable).sort());
    expect(offered).toContain('directories.read');
    expect(new Set(offered).size).toBe(offered.length);
  });
});
