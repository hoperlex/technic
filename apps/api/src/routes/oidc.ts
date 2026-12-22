import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../config';
import { findPortalSessionByToken, portalSessionRefusal } from '../auth/portal-sessions';
import {
  clearRefreshCookie,
  readPortalSessionCookie,
  setPortalSessionCookies,
} from '../lib/cookies';
import { errorHandler } from '../lib/error-handler';
import { logger } from '../logger';
import {
  authorizationUrl,
  breakerOpen,
  ensureDiscovery,
  exchangeCode,
  issParameterAcceptable,
  KcError,
  newPkce,
  verifyAccessToken,
  verifyIdToken,
} from '../services/sso/oidc';
import {
  clearLoginState,
  newStateValue,
  readLoginState,
  startLoginState,
} from '../services/sso/login-state';
import { safeReturnUrl } from '../services/sso/return-url';
import { signInWithIdentity } from '../services/sso/sign-in';
import type { SsoLoginError } from '@technic/contracts';

/**
 * The browser entry of the su10 sign-in (ADR 0266, stage 3): `GET /api/auth/oidc/login` and
 * `GET /api/auth/oidc/callback`, registered OUTSIDE `/api/v1` and at all times.
 *
 * **Outside `/api/v1`, so outside both gates.** The SSO console builds the redirect URI as
 * `<API>/api/auth/oidc/callback`, and the maintenance and client-contract gates cover `/api/v1`
 * only (`isGatedPath`): these are browser NAVIGATIONS, which carry neither client headers nor a
 * CSRF token, and the callback arrives from su10 by design (`Sec-Fetch-Site: same-site`), which is
 * why no route here asks for the session guard.
 *
 * **Always registered, never a raw 404.** With the variables unset, discovery not reached or the
 * breaker open, a browser that still carries the marker of an earlier su10 sign-in must find the
 * form with a message, not an error page: both routes answer 302 to `/login?sso_error=unavailable`.
 * Maintenance mode answers `maintenance` the same way and, like the check above, before the
 * database is touched (plan A14) — the cutover migrates it.
 *
 * **Every failure is a redirect to a page that explains it** and never echoes a request parameter:
 * the query of the callback carries `code`, `state` and `session_state`, and none of them is logged
 * or reflected. The log line says only which step stopped.
 */

const loginPage = (error: SsoLoginError): string => `/login?sso_error=${error}`;

function noStore(reply: FastifyReply): void {
  reply.header('Cache-Control', 'no-store');
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

async function hasLiveSession(req: FastifyRequest): Promise<boolean> {
  const raw = readPortalSessionCookie(req);
  if (!raw) return false;
  const row = await findPortalSessionByToken(raw);
  return !!row && !portalSessionRefusal(row, new Date());
}

export default async function oidcRoutes(app: FastifyInstance): Promise<void> {
  // A navigation, not an API call: a person who reloads the callback, a garage full of drivers behind
  // one address signing in at shift start, a login screen that redirects on load. The ceiling is
  // generous (the global per-address limit is 300 a minute; the password form's is 10 because that
  // one is guessable), and what happens past it is below.
  const limit = { rateLimit: { max: 120, timeWindow: '1 minute' } };

  // The limiter answers a refusal as JSON, and a browser that navigated here would show a bare error
  // object. Past the limit these two routes redirect to the form with a message instead, the same
  // page every other «cannot sign in through su10 right now» lands on. Scoped to this plugin: every
  // other error goes to the portal's handler unchanged.
  app.setErrorHandler((error: FastifyError, req, reply) => {
    if (error.statusCode === 429) {
      noStore(reply);
      return reply.redirect(loginPage('unavailable'), 302);
    }
    return errorHandler(error, req, reply);
  });

  app.get('/login', { config: limit }, async (req, reply) => {
    noStore(reply);
    if (config.maintenance.enabled) return reply.redirect(loginPage('maintenance'), 302);
    const discovery = await ensureDiscovery();
    if (!discovery || breakerOpen()) return reply.redirect(loginPage('unavailable'), 302);

    const query = req.query as Record<string, unknown>;
    const state = newStateValue();
    const nonce = newStateValue();
    const pkce = newPkce();
    startLoginState(req, reply, {
      state,
      nonce,
      verifier: pkce.verifier,
      returnUrl: safeReturnUrl(query.returnUrl),
      createdAt: Date.now(),
    });
    return reply.redirect(
      authorizationUrl(discovery, { state, nonce, challenge: pkce.challenge }),
      302,
    );
  });

  app.get('/callback', { config: limit }, async (req, reply) => {
    noStore(reply);
    if (config.maintenance.enabled) return reply.redirect(loginPage('maintenance'), 302);
    const discovery = await ensureDiscovery();
    if (!discovery || breakerOpen()) return reply.redirect(loginPage('unavailable'), 302);

    const query = req.query as Record<string, unknown>;
    const state = text(query.state);
    const pending = state ? readLoginState(req, state) : null;

    // No state cookie of this callback: the sign-in already finished (another tab, a reload of the
    // callback URL) or never started here. A live session means the first — the person is signed
    // in, and the `returnUrl` lived in the cookie that is gone, so they go to the start page.
    if (!pending) {
      if (await hasLiveSession(req)) return reply.redirect(`${config.publicOrigin}/`, 302);
      return reply.redirect(loginPage('state'), 302);
    }
    // One use: the state cookie is spent whatever comes next, so a replayed callback is a state error.
    clearLoginState(reply, pending.state);

    // Keycloak's own refusal (the person declined, the client is misconfigured…). The code maps to
    // two of ours; the raw parameter is never echoed or logged.
    if (text(query.error)) {
      return reply.redirect(
        loginPage(text(query.error) === 'access_denied' ? 'access_denied' : 'failed'),
        302,
      );
    }
    if (!issParameterAcceptable(text(query.iss))) {
      logger.warn({ step: 'iss' }, 'Единый вход: параметр iss ответа не принят');
      return reply.redirect(loginPage('failed'), 302);
    }
    const code = text(query.code);
    if (!code) return reply.redirect(loginPage('failed'), 302);

    try {
      const tokens = await exchangeCode(code, pending.verifier);
      if (!tokens.idToken || !tokens.refreshToken) {
        logger.warn({ step: 'tokens' }, 'Единый вход: ответ без id_token или refresh_token');
        return reply.redirect(loginPage('failed'), 302);
      }
      const id = await verifyIdToken(tokens.idToken, pending.nonce);
      const access = await verifyAccessToken(tokens.accessToken);
      if (id.subject !== access.subject) {
        logger.warn({ step: 'subject' }, 'Единый вход: sub id_token и access token различаются');
        return reply.redirect(loginPage('failed'), 302);
      }
      // No access role, no session — and no request either: the person was not let in to this portal.
      if (!access.hasAccess) return reply.redirect('/no-access', 302);

      const outcome = await signInWithIdentity({
        identity: {
          subject: id.subject,
          email: id.email || access.email,
          emailVerified: id.emailVerified || access.emailVerified,
          fullName: id.fullName,
          sid: id.sid ?? access.sid,
        },
        refreshToken: tokens.refreshToken,
        idToken: tokens.idToken,
        ctx: { ip: req.ip, userAgent: req.headers['user-agent'] },
        replacesSessionToken: readPortalSessionCookie(req),
      });
      switch (outcome.kind) {
        case 'session':
          // A pre-1b refresh cookie left in the jar would be a way back into another account, the
          // same reason the password sign-in clears it.
          clearRefreshCookie(reply);
          setPortalSessionCookies(reply, outcome.session);
          return reply.redirect(`${config.publicOrigin}${pending.returnUrl}`, 302);
        case 'no_access':
          return reply.redirect('/no-access', 302);
        case 'access_requested':
          return reply.redirect('/access-requested', 302);
        case 'driver_closed':
          return reply.redirect(loginPage('driver_closed'), 302);
      }
    } catch (error) {
      const unreachable = error instanceof KcError && error.kind === 'unreachable';
      logger.warn(
        { step: 'callback', reason: error instanceof KcError ? error.message : 'error' },
        'Единый вход: вход не завершён',
      );
      return reply.redirect(loginPage(unreachable ? 'unavailable' : 'failed'), 302);
    }
  });
}
