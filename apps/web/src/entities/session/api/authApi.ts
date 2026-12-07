import type {
  AuthUser,
  CaptchaConfig,
  ChangePasswordInput,
  LoginInput,
  LoginResult,
  PasswordResetConfirmInput,
  PasswordResetRequestInput,
  RegisterInput,
  ResendVerificationInput,
  VerifyEmailInput,
} from '@technic/contracts';
import {
  apiFetch,
  clear as clearSession,
  clearOlderServerGuard,
  isApiError,
  reloadForOlderServer,
  startSession,
} from '@shared/api';

export const authApi = {
  /**
   * Рантайм-настройка виджета капчи, а не челлендж: сам челлендж теперь целиком у Яндекса, порталу
   * от сервера нужен только клиентский ключ. Ключ приходит запросом, а не вшит в бандл, поэтому его
   * смена не требует пересборки веба, а «включена ли капча» остаётся одним решением сервера — общим
   * и для формы, и для проверки. Без перепроверки сессии: ручку зовёт тот, кто ещё не вошёл.
   */
  captcha(): Promise<CaptchaConfig> {
    return apiFetch('/auth/captcha', { noRecheck: true });
  },

  /**
   * Sign in. The server sets the session cookie (and the CSRF one) and still answers with an access
   * token for tabs of the previous client; this client ignores it — it holds no credential.
   *
   * The sign-in is confirmed by `/auth/me` before the tab believes it: a cookie that never came
   * back (a server older than this client reads only `Authorization`) would otherwise show the
   * portal signed in and fail on the first request. A 401 right here is exactly that rollback
   * (ADR 0261, decision 9), cured by one reload that fetches the old client.
   */
  async login(input: LoginInput): Promise<LoginResult> {
    const result = await apiFetch<LoginResult>('/auth/login', {
      method: 'POST',
      body: input,
      noRecheck: true,
    });
    // A sign-in is a new session: its number devalues a re-check begun by the previous one.
    startSession(result.user.id);
    try {
      const user = await apiFetch<AuthUser>('/auth/me', { noRecheck: true });
      clearOlderServerGuard();
      return { ...result, user };
    } catch (error) {
      clearSession();
      if (isApiError(error) && error.status === 401) reloadForOlderServer();
      throw error;
    }
  },

  register(input: RegisterInput): Promise<{ ok: boolean; message: string }> {
    return apiFetch('/auth/register', { method: 'POST', body: input, noRecheck: true });
  },

  /** Подтверждение адреса по ссылке из письма (ADR 0072). */
  verifyEmail(input: VerifyEmailInput): Promise<{ ok: boolean; message: string }> {
    return apiFetch('/auth/verify-email', { method: 'POST', body: input, noRecheck: true });
  },

  resendVerification(input: ResendVerificationInput): Promise<{ ok: boolean; message: string }> {
    return apiFetch('/auth/verify-email/resend', { method: 'POST', body: input, noRecheck: true });
  },

  requestPasswordReset(
    input: PasswordResetRequestInput,
  ): Promise<{ ok: boolean; message: string }> {
    return apiFetch('/auth/password-reset/request', {
      method: 'POST',
      body: input,
      noRecheck: true,
    });
  },

  confirmPasswordReset(
    input: PasswordResetConfirmInput,
  ): Promise<{ ok: boolean; message: string }> {
    return apiFetch('/auth/password-reset/confirm', {
      method: 'POST',
      body: input,
      noRecheck: true,
    });
  },

  me(): Promise<AuthUser> {
    return apiFetch('/auth/me');
  },

  /**
   * The CSRF header goes with the POST like with every unsafe method. No re-check: a 401 here means
   * the session is already gone, which is what the person asked for.
   */
  async logout(): Promise<void> {
    await apiFetch('/auth/logout', { method: 'POST', noRecheck: true });
    clearSession();
  },

  /**
   * The same person changes the password: the session stays the tab's own, and nothing is renewed
   * here. The server replaces the session and the CSRF cookie in the answer, and the transport reads
   * the new CSRF value from the cookie on every request, so no copy of it can be left behind.
   */
  changePassword(input: ChangePasswordInput): Promise<LoginResult> {
    return apiFetch<LoginResult>('/auth/change-password', { method: 'POST', body: input });
  },
};
