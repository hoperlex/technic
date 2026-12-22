import { Button } from 'antd';
import { useNavigate } from 'react-router';
import { SSO_LOGIN_PATH } from '@technic/contracts';
import { useAuth } from '@entities/session';
import { enterThroughSso } from './ssoLogin';
import { SsoStatusCard } from './SsoStatusCard';

/**
 * `/access-requested`: the portal has an access request from this su10 identity (just created, or
 * still waiting). «Проверить ещё раз» goes through su10 again — the request may have been approved
 * since, and the sign-in is the only way to find out. It uses the fixed entry path: the person has
 * no session here and the page needs no round trip to the server's configuration to leave.
 */
export function AccessRequestedPage() {
  const { logout } = useAuth();
  const navigate = useNavigate();
  return (
    <SsoStatusCard
      title="Заявка на доступ"
      actions={
        <>
          <Button
            type="primary"
            size="large"
            block
            onClick={() => enterThroughSso(SSO_LOGIN_PATH, '/', false)}
          >
            Проверить ещё раз
          </Button>
          <Button size="large" block onClick={() => void logout().then(() => navigate('/login'))}>
            Выйти
          </Button>
        </>
      }
    >
      Заявка отправлена администратору портала. Вход откроется после её одобрения.
    </SsoStatusCard>
  );
}
