import { Space, Tag } from 'antd';
import { roleLabels, type IdentityHintMatch, type IdentityUserHintDto } from '@technic/contracts';
import { formatDateTime } from '@shared/lib';

const MATCH_LABELS: Record<IdentityHintMatch, string> = {
  email: 'почта',
  name: 'ФИО',
  emailLocalPart: 'начало почты',
};

/**
 * A «похожий пользователь» as the administrator reads it before linking: who, in what role, when
 * they last signed in and what made the portal think it is the same person.
 *
 * The role and the last sign-in are not decoration. Namesakes are told apart by them, and an
 * account that never signed in or is switched off is a very different candidate from an employee
 * who worked yesterday.
 */
export function IdentityUserHint({ hint }: { hint: IdentityUserHintDto }) {
  return (
    <Space size={[6, 2]} wrap>
      <span>{hint.fullName}</span>
      <span style={{ color: 'rgba(0,0,0,.45)' }}>
        {hint.email}
        {hint.role ? ` · ${roleLabels[hint.role]}` : ''}
        {' · '}
        {hint.lastLoginAt ? `вход ${formatDateTime(hint.lastLoginAt)}` : 'не входил(а)'}
      </span>
      {hint.isActive ? null : <Tag>не активирована</Tag>}
      {hint.matchedBy.map((match) => (
        <Tag key={match} color={match === 'name' ? 'default' : 'green'}>
          {MATCH_LABELS[match]}
        </Tag>
      ))}
    </Space>
  );
}
