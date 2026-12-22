import { Alert, Button, Space } from 'antd';
import { identityHoldReasonLabels, type IdentityHoldDto } from '@technic/contracts';

interface Props {
  hold: IdentityHoldDto;
  busy: boolean;
  onApply: () => void;
  onDismiss: () => void;
}

/**
 * The brake of D7 (plan §5): su10 took access from many people at once, or read the group empty,
 * and the portal has NOT revoked anyone yet. This banner is where a person decides, so it stays
 * above every filter and offers both outcomes with equal weight.
 */
export function IdentityHoldBanner({ hold, busy, onApply, onDismiss }: Props) {
  const count = hold.links.filter((link) => link.state === 'held').length;
  return (
    <Alert
      type="warning"
      showIcon
      title={`Отзыв доступа придержан: ${count}`}
      description={`${identityHoldReasonLabels[hold.reason]}. Пока вы не решите, вход этих сотрудников не закрыт.`}
      action={
        <Space>
          <Button danger size="small" disabled={busy} onClick={onApply}>
            Применить отзыв
          </Button>
          <Button size="small" disabled={busy} onClick={onDismiss}>
            Отклонить
          </Button>
        </Space>
      }
    />
  );
}
