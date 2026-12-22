import { Suspense, useState } from 'react';
import { App, Button, Card, Form, Input, Spin, Typography } from 'antd';
import { Link, useLocation, useNavigate } from 'react-router';
import { normalizeEmail } from '@technic/contracts';
import { foreignReferrerOrigin, hasSsoMarker, useAuth } from '@entities/session';
import { sessionErrorMessage } from '@entities/session';
import { SsoLoginHead } from './ssoLazy';

/**
 * Whether this visit MIGHT leave for su10 on its own, guessed without the server's word: the marker
 * of a previous su10 sign-in or a foreign referrer, and none of the addresses that always show the
 * form. Only a visit that might leave waits behind a spinner; everybody else sees the form at once.
 * The su10 head (lazy) settles the guess with the server's configuration and the rest of the guards.
 */
function mightLeaveForSso(search: string): boolean {
  if (/[?&](sso_error|password)=/.test(search)) return false;
  return hasSsoMarker() || foreignReferrerOrigin() !== null;
}

export function LoginPage() {
  const { login } = useAuth();
  const { message } = App.useApp();
  const navigate = useNavigate();
  const location = useLocation();
  const [loading, setLoading] = useState(false);
  const [leaving, setLeaving] = useState(() => mightLeaveForSso(location.search));

  const onFinish = async (values: { email: string; password: string }) => {
    setLoading(true);
    try {
      await login(values.email, values.password);
      const from = (location.state as { from?: { pathname?: string } } | null)?.from?.pathname;
      // На корень, а не на жёстко зашитый раздел: какой из них открыт этой учётке, решает
      // стартовая страница по реестру. `/waste` закрыт половине ролей (ADR 0025), и вход
      // приводил их на гейт, а оттуда — на смену пароля.
      navigate(from ?? '/', { replace: true });
    } catch (e) {
      message.error(sessionErrorMessage(e));
    } finally {
      setLoading(false);
    }
  };

  // Nothing is drawn while a visit that might leave is being decided: a form that flashes and is then
  // left is worse than a spinner.
  if (leaving) {
    return (
      <>
        <Spin size="large" style={{ margin: '40vh auto', display: 'block' }} />
        <Suspense fallback={null}>
          <SsoLoginHead leaving onStay={() => setLeaving(false)} />
        </Suspense>
      </>
    );
  }

  return (
    <div
      style={{
        minHeight: '100dvh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
      }}
    >
      {/* Карточка держит прежнюю ширину, пока экран её вмещает, и сжимается на телефоне. */}
      <Card style={{ width: '100%', maxWidth: 380 }}>
        <Typography.Title level={3} style={{ textAlign: 'center' }}>
          Вход в портал
        </Typography.Title>
        <Suspense fallback={null}>
          <SsoLoginHead leaving={false} onStay={() => setLeaving(false)} />
        </Suspense>
        <Form layout="vertical" onFinish={onFinish} requiredMark={false}>
          {/* Логин вставляют из письма — вместе с пробелом на конце (`normalizeEmail`). */}
          <Form.Item
            name="email"
            label="Email"
            normalize={normalizeEmail}
            rules={[{ required: true, type: 'email', message: 'Введите корректный email' }]}
          >
            <Input autoComplete="username" size="large" />
          </Form.Item>
          <Form.Item
            name="password"
            label="Пароль"
            rules={[{ required: true, message: 'Введите пароль' }]}
          >
            <Input.Password autoComplete="current-password" size="large" />
          </Form.Item>
          <Button type="primary" htmlType="submit" size="large" block loading={loading}>
            Войти
          </Button>
        </Form>
        <div style={{ textAlign: 'center', marginTop: 16 }}>
          <Link to="/forgot-password">Забыли пароль?</Link>
        </div>
        <div style={{ textAlign: 'center', marginTop: 8 }}>
          Нет аккаунта? <Link to="/register">Зарегистрироваться</Link>
        </div>
      </Card>
    </div>
  );
}
