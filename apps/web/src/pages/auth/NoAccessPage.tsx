import { Button } from 'antd';
import { useNavigate } from 'react-router';
import { useAuth } from '@entities/session';
import { SsoStatusCard } from './SsoStatusCard';

/**
 * `/no-access`: su10 knows the person, the portal does not let them in (no access role, a rejected
 * or inactive account), or the su10 session lost its role in the middle of work. The server sends the
 * browser here instead of the login form on purpose: the form would lead straight back to su10 and
 * to the same refusal.
 *
 * The password is offered because an account may have both ways in, and drivers and contractors
 * never needed su10 at all.
 */
export function NoAccessPage() {
  const { logout } = useAuth();
  const navigate = useNavigate();
  return (
    <SsoStatusCard
      title="Нет доступа к АВТО"
      actions={
        <>
          <Button
            type="primary"
            size="large"
            block
            onClick={() => void navigate('/login?password=1')}
          >
            Войти по паролю портала
          </Button>
          <Button size="large" block onClick={() => void logout().then(() => navigate('/login'))}>
            Выйти
          </Button>
        </>
      }
    >
      Запросите доступ у администратора.
    </SsoStatusCard>
  );
}
