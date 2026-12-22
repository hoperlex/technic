import { Space, Tag, Typography } from 'antd';
import type { UserAccountDto } from '@technic/contracts';

const same = (a: string, b: string) =>
  a.trim().replace(/\s+/gu, ' ').toLocaleLowerCase('ru') ===
  b.trim().replace(/\s+/gu, ' ').toLocaleLowerCase('ru');

/**
 * What an account card says about the su10 single sign-on (ADR 0266): linked, revoked, and the
 * person as su10 knows them.
 *
 * The su10 e-mail and name are shown only when they differ from the portal's (D5): the portal's own
 * values are never overwritten from su10, so a difference is information — the same person under
 * another address — and a repeat of the same values is noise. «Доступ отозван» is the state that
 * closes password sign-in (D7), and it is the reason an administrator opens the card at all.
 *
 * A slice of its own, not a part of `@entities/user-account`: that slice is on the first screen (the
 * menu badge reads it) and everything added to it is paid for by every page, while only the account
 * registry and the account form show these marks. It imports only TYPES from the contracts for the
 * same reason: a runtime import of the contracts' sso module would drag it into the first download.
 */
export function IdentityMarks({ account }: { account: UserAccountDto }) {
  const { identity } = account;
  if (!identity) return null;
  const kcEmail =
    identity.kcEmail && !same(identity.kcEmail, account.email) ? identity.kcEmail : null;
  const kcName =
    identity.kcFullName && !same(identity.kcFullName, account.fullName)
      ? identity.kcFullName
      : null;
  return (
    <Space size={[4, 2]} wrap>
      <Tag color="blue">связан с единым входом</Tag>
      {identity.accessRevokedAt ? <Tag color="red">доступ отозван в едином входе</Tag> : null}
      {kcName || kcEmail ? (
        <Typography.Text type="secondary">
          в su10: {[kcName, kcEmail].filter(Boolean).join(', ')}
        </Typography.Text>
      ) : null}
    </Space>
  );
}
