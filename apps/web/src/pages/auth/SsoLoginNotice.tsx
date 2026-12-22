import { Alert } from 'antd';
import { SSO_LOGIN_ERRORS, type SsoLoginError } from '@technic/contracts';

/**
 * What the person is told when su10 sent them back to the login form (`/login?sso_error=<code>`).
 * The server's codes are a closed list; an unknown one reads as the general failure, because a page
 * that shows nothing would leave the person guessing why the button did not work.
 *
 * Each text names the next step: all of them leave the password form below usable.
 */
const NOTICES: Record<SsoLoginError, string> = {
  state:
    'Вход через su10 не завершён: страница входа устарела. Нажмите «Войти через su10» ещё раз.',
  maintenance:
    'Портал закрыт на технические работы. Вход через su10 заработает после их окончания.',
  unavailable:
    'Единый вход сейчас недоступен. Войдите по паролю портала или повторите попытку позже.',
  driver_closed:
    'Карточка водителя закрыта, поэтому войти через su10 нельзя. Обратитесь к администратору портала.',
  access_denied: 'Вход через su10 отменён или отклонён. Можно повторить его или войти по паролю.',
  failed: 'Не удалось войти через su10. Повторите попытку или войдите по паролю портала.',
};

function isKnown(code: string): code is SsoLoginError {
  return (SSO_LOGIN_ERRORS as readonly string[]).includes(code);
}

export function SsoLoginNotice({ code }: { code: string }) {
  return (
    <Alert
      type="warning"
      showIcon
      role="alert"
      style={{ marginBottom: 16 }}
      title={NOTICES[isKnown(code) ? code : 'failed']}
    />
  );
}
