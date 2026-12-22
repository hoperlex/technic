import type {
  AuthUser,
  CaptchaConfig,
  ChangePasswordInput,
  LoginInput,
  LoginResult,
  LogoutResultDto,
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
  setSsoUnavailable,
  startSession,
} from '@shared/api';

/**
 * A POST of someone who has no session to re-check (registration, the letters, the reset of a
 * password): a refusal there is an answer.
 */
/**
 * The sign-out family: the CSRF header goes with the POST like with every unsafe method, and there is
 * no re-check — a 401 here means the session is already gone, which is what the person asked for.
 * The answer carries `endSessionUrl` when the session was an su10 one.
 */
const LEAVE = { method: 'POST', noRecheck: true, identity: true } as const;

function afterLeave(result: LogoutResultDto | undefined): LogoutResultDto | undefined {
  clearSession();
  // Only after the server has revoked the session: other tabs end theirs on this word, and a
  // sign-out that did not reach the server would end them while the cookie is still good.
  announceAccount(null);
  return result;
}

const postOpen = <T>(path: string, body: unknown): Promise<T> =>
  apiFetch<T>(path, { method: 'POST', body, noRecheck: true });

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
   * Sign in. The server sets the session cookie (and the CSRF one) and answers with the user only:
   * the tab holds no credential.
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
    // The password does not depend on Keycloak, and this session replaces the su10 one.
    setSsoUnavailable(false);
    // No verdict from the server (`null`): the browser IS signed in, so the account the sign-in
    // itself returned stands.
    const user = ((await confirmSignIn(result.user.id)) ?? result.user) as AuthUser;
    // Every other tab of this browser shares the cookie that has just changed hands.
    announceAccount(user.id);
    return { ...result, user };
  },

  register(input: RegisterInput): Promise<{ ok: boolean; message: string }> {
    return postOpen('/auth/register', input);
  },

  /** Подтверждение адреса по ссылке из письма (ADR 0072). */
  verifyEmail(input: VerifyEmailInput): Promise<{ ok: boolean; message: string }> {
    return postOpen('/auth/verify-email', input);
  },

  resendVerification(input: ResendVerificationInput): Promise<{ ok: boolean; message: string }> {
    return postOpen('/auth/verify-email/resend', input);
  },

  requestPasswordReset(
    input: PasswordResetRequestInput,
  ): Promise<{ ok: boolean; message: string }> {
    return postOpen('/auth/password-reset/request', input);
  },

  confirmPasswordReset(
    input: PasswordResetConfirmInput,
  ): Promise<{ ok: boolean; message: string }> {
    return postOpen('/auth/password-reset/confirm', input);
  },

  /** Who the browser is signed in as, whoever this tab believes it is: no claim goes with it. */
  me(): Promise<AuthUser> {
    return apiFetch('/auth/me', { identity: true });
  },

  /** The ordinary sign-out (see `leave`). */
  async logout(): Promise<LogoutResultDto | undefined> {
    return afterLeave(await apiFetch<LogoutResultDto | undefined>('/auth/logout', LEAVE));
  },

  /**
   * «Выйти везде»: every session of the account ends, not only this browser's. Answers like the
   * ordinary sign-out; for an su10 session it names the end-session page to leave through.
   */
  async logoutAll(): Promise<LogoutResultDto | undefined> {
    return afterLeave(await apiFetch<LogoutResultDto | undefined>('/auth/logout-all', LEAVE));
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
