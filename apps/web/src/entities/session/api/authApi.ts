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
  announceAccount,
  apiFetch,
  clear as clearSession,
  confirmSignIn,
  reloadForOlderServer,
  startSession,
  type ApiError,
} from '@shared/api';

/** The sign-in was overtaken by another one in this browser; the person signs in again. */
const SESSION_CHANGED = {
  code: 'session_changed',
  message: 'Учётная запись в браузере сменилась. Повторите вход.',
  status: 409,
} as ApiError;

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
   * portal signed in and fail on the first request. Only a 401 there means that — exactly that
   * rollback (ADR 0261, decision 9), cured by one reload that fetches the old client. A server that
   * cannot answer is not a verdict: the browser IS signed in, so after a few tries the tab goes on
   * with the account the sign-in returned instead of showing an error under the login form.
   */
  async login(input: LoginInput): Promise<LoginResult> {
    const result = await apiFetch<LoginResult>('/auth/login', {
      method: 'POST',
      body: input,
      noRecheck: true,
      identity: true,
    });
    // A sign-in is a new session: its number devalues a re-check begun by the previous one.
    startSession(result.user.id);
    const confirmed = await confirmSignIn(result.user.id);
    if (confirmed.status === 'denied') {
      clearSession();
      reloadForOlderServer();
      throw confirmed.error;
    }
    // Void: another sign-in or sign-out took the session over, or the browser holds another
    // account. Nothing is announced and nothing adopted; a session of another number is not ours to
    // end, the other account's reload has begun.
    if (confirmed.status === 'stale' || confirmed.status === 'switched') {
      if (confirmed.status === 'switched') clearSession();
      throw SESSION_CHANGED;
    }
    const user = confirmed.status === 'user' ? (confirmed.user as AuthUser) : result.user;
    // Every other tab of this browser shares the cookie that has just changed hands.
    announceAccount(user.id);
    return { ...result, user };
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

  /** Who the browser is signed in as, whoever this tab believes it is: no claim goes with it. */
  me(): Promise<AuthUser> {
    return apiFetch('/auth/me', { identity: true });
  },

  /**
   * The CSRF header goes with the POST like with every unsafe method. No re-check: a 401 here means
   * the session is already gone, which is what the person asked for.
   */
  async logout(): Promise<void> {
    await apiFetch('/auth/logout', { method: 'POST', noRecheck: true, identity: true });
    clearSession();
    // Only after the server has revoked the session: other tabs end theirs on this word, and a
    // sign-out that did not reach the server would end them while the cookie is still good.
    announceAccount(null);
  },

  /**
   * The same person changes the password: the session stays the tab's own, and nothing is renewed
   * here. The server replaces the session and the CSRF cookie in the answer, and the transport reads
   * the new CSRF value from the cookie on every request, so no copy of it can be left behind.
   */
  async changePassword(input: ChangePasswordInput): Promise<LoginResult> {
    const result = await apiFetch<LoginResult>('/auth/change-password', {
      method: 'POST',
      body: input,
    });
    // The cookies were replaced under every tab of the browser; the account is the same.
    announceAccount(result.user.id);
    return result;
  },
};
