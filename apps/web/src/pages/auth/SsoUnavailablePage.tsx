import { Button, theme } from 'antd';
import { SsoStatusCard } from './SsoStatusCard';

/**
 * Shown over the portal while the server reports 503 `sso_unavailable`: Keycloak has been
 * unreachable longer than the su10 session is allowed to be served without it. The portal itself is
 * up and the password does not depend on Keycloak, so the way out is offered at once. A password
 * sign-in replaces the su10 session; an account made from an access request whose temporary password
 * has expired needs the administrator (the login form says so).
 *
 * A layer over the page, not a page of its own: the person may be in the middle of a form, and the
 * moment Keycloak answers again the layer goes (the next `/auth/me` lowers the flag) and the form is
 * still there.
 */
export function SsoUnavailablePage() {
  const { token } = theme.useToken();
  return (
    <div style={{ position: 'fixed', inset: 0, zIndex: 2000, background: token.colorBgLayout }}>
      <SsoStatusCard
        title="Единый вход недоступен"
        actions={
          <>
            <Button
              type="primary"
              size="large"
              block
              onClick={() => window.location.assign('/login?password=1')}
            >
              Войти по паролю портала
            </Button>
            <Button size="large" block onClick={() => window.location.reload()}>
              Повторить
            </Button>
          </>
        }
      >
        Сервис единого входа su10 сейчас не отвечает. Работа в портале продолжится, когда он снова
        заработает, или войдите по паролю портала.
      </SsoStatusCard>
    </div>
  );
}
