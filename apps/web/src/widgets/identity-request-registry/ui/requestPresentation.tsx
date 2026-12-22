import { Space, Tag, Typography } from 'antd';
import {
  identityRequestOriginLabels,
  type IdentityRequestDto,
  type IdentityRequestOrigin,
} from '@technic/contracts';
import { IdentityUserHint } from '@features/identity-request-actions';
import { formatDate, formatDateTime } from '@shared/lib';

/**
 * How one request reads on screen, shared by the table and the phone card: two surfaces that must
 * tell the same story, or the same person would look decided on one and waiting on the other.
 */

const ORIGIN_COLORS: Record<IdentityRequestOrigin, string> = { kc_sync: 'blue', login: 'green' };

export const originTag = (request: IdentityRequestDto) => (
  <Tag color={ORIGIN_COLORS[request.origin]}>{identityRequestOriginLabels[request.origin]}</Tag>
);

/** The person's name with the one fact that changes how to read the row: su10 no longer lets them in. */
export const nameCell = (request: IdentityRequestDto) => (
  <Space size={[8, 2]} wrap>
    <span>{request.fullName}</span>
    {request.inGroup ? null : (
      <Tag
        color="orange"
        title="Доступ снят в su10: заявка остаётся, пока по ней есть решение или вход"
      >
        доступ снят в su10
      </Tag>
    )}
  </Space>
);

/** «Входы»: a request made by the access group alone has no sign-in yet. */
export const loginsCell = (request: IdentityRequestDto) =>
  request.firstSeenAt ? (
    <span title={`Первый вход: ${formatDateTime(request.firstSeenAt)}`}>
      последний: {formatDateTime(request.lastSeenAt)}
    </span>
  ) : (
    <Typography.Text type="secondary">ещё не входил(а)</Typography.Text>
  );

/** Only a waiting request has hints; for the others they would offer to link what is decided. */
export const hintsCell = (request: IdentityRequestDto) =>
  request.hints.length > 0 ? (
    <Space orientation="vertical" size={4}>
      {request.hints.map((hint) => (
        <IdentityUserHint key={hint.userId} hint={hint} />
      ))}
    </Space>
  ) : (
    '—'
  );

/** Who decided and what: the answer to «why is this person not waiting any more». */
export const decisionText = (request: IdentityRequestDto): string => {
  const when = request.decidedAt ? `, ${formatDate(request.decidedAt)}` : '';
  const who = request.linkedAutomatically
    ? 'автоматически по адресу'
    : request.decidedByName
      ? request.decidedByName
      : '';
  if (request.status === 'linked') {
    const account = request.linkedUser
      ? `${request.linkedUser.fullName} (${request.linkedUser.email})`
      : 'учётной записи';
    return `Привязан к ${account}${who ? `: ${who}` : ''}${when}`;
  }
  if (request.status === 'rejected') return `Отклонена${who ? `: ${who}` : ''}${when}`;
  return '';
};
