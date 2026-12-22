import { z } from 'zod';

/**
 * Shape checks of the su10 variables (ADR 0266): the two groups, each all-or-nothing, judged from a
 * plain environment object.
 *
 * **Pure on purpose — no `config`, no network, no database.** Two callers need the same verdict from
 * different places: `config.ts` throws at API start, and `scripts/sso-config-check.ts` is the deploy
 * preflight that must say the same thing BEFORE the containers are replaced (it cannot import
 * `config.ts`, which validates the whole environment on import and would die on the first unrelated
 * problem before it could explain this one). One function means the preflight cannot pass an
 * environment the API then refuses to start with.
 *
 * Issues carry names and kinds, never values: the preflight prints them into a deploy log, and the
 * values include a client secret and an encryption key.
 */

export type SsoEnv = Readonly<Record<string, string | undefined>>;

export type SsoEnvProblem =
  /** A variable the group needs is empty. */
  | 'missing'
  /** Not an absolute URL. */
  | 'not_url'
  /** `http://` where production demands https. */
  | 'not_https'
  /** `OIDC_REDIRECT_URI` does not live on `PUBLIC_ORIGIN`. */
  | 'origin'
  /** `SSO_ENCRYPTION_KEY` is not 32 bytes of base64. */
  | 'key'
  /** A `CHANGE_ME` placeholder left in a secret (production only). */
  | 'placeholder'
  /** A tuning variable the API's own parse refuses (not a positive integer; scopes without `openid`). */
  | 'invalid';

export interface SsoEnvIssue {
  group: 'sign-in' | 'sync';
  name: string;
  problem: SsoEnvProblem;
}

/** Everything of the sign-in group that is not shared with the sync group. */
export const SIGN_IN_OWN_NAMES = [
  'OIDC_CLIENT_ID',
  'OIDC_CLIENT_SECRET',
  'OIDC_REDIRECT_URI',
  'OIDC_POST_LOGOUT_REDIRECT_URI',
  'SSO_ENCRYPTION_KEY',
] as const;

/** The sign-in group is these six (`OIDC_ISSUER` is also the sync group's). */
export const SIGN_IN_REQUIRED = ['OIDC_ISSUER', ...SIGN_IN_OWN_NAMES] as const;

export const SYNC_OWN_NAMES = [
  'KC_ADMIN_API',
  'KC_ADMIN_CLIENT_ID',
  'KC_ADMIN_CLIENT_SECRET',
  'KC_ACCESS_GROUP',
] as const;

export const SYNC_REQUIRED = ['OIDC_ISSUER', ...SYNC_OWN_NAMES] as const;

/**
 * The tuning variables of the sign-in, parsed by ONE schema for both callers: `config.ts` spreads it
 * into the API's environment schema, and the deploy preflight runs it on the candidate's environment.
 * A second copy of «positive integer» or «scopes must contain openid» in the preflight would pass
 * what the API then refuses to start with — the exact outage the preflight exists to prevent.
 *
 * A blank value is «left at the default», as `NAME=` in an env file means everywhere in this file's
 * neighbours. `openid` is required in the scopes: without it Keycloak answers a plain OAuth2 token
 * with no id_token, and every sign-in would fail at the callback after the person had typed a
 * password.
 */
const blankAsDefault = (value: unknown): unknown =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;
const positiveSeconds = (fallback: number) =>
  z.preprocess(blankAsDefault, z.coerce.number().int().positive().default(fallback));

export const ssoTuningShape = {
  OIDC_SCOPES: z.preprocess(
    blankAsDefault,
    z
      .string()
      .default('openid email profile')
      .refine((scopes) => scopes.split(/\s+/).includes('openid'), {
        message: 'OIDC_SCOPES must contain openid',
      }),
  ),
  OIDC_ACCESS_ROLE: z.preprocess(blankAsDefault, z.string().default('access')),
  OIDC_RECHECK_SEC: positiveSeconds(300),
  OIDC_ACTIVITY_WINDOW_SEC: positiveSeconds(1800),
  OIDC_MAX_OFFLINE_SEC: positiveSeconds(3600),
};

const ssoTuningSchema = z.object(ssoTuningShape);

const SECRET_NAMES = [
  'OIDC_CLIENT_SECRET',
  'KC_ADMIN_CLIENT_SECRET',
  'SSO_ENCRYPTION_KEY',
] as const;
const PLACEHOLDER_RE = /CHANGE_ME/i;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const trimmed = (value: string | undefined): string => value?.trim() ?? '';

/** Bytes of a standard-base64 value, `null` when it is not strictly base64. */
export function decodeBase64Strict(value: string): Buffer | null {
  if (!BASE64_RE.test(value) || value.length % 4 !== 0) return null;
  return Buffer.from(value, 'base64');
}

function urlProblem(value: string, isProd: boolean): SsoEnvProblem | null {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return 'not_url';
  }
  return isProd && parsed.protocol !== 'https:' ? 'not_https' : null;
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

export interface SsoEnvContext {
  /** `PUBLIC_ORIGIN`; empty skips the origin check of the redirect URI. */
  publicOrigin: string;
  isProd: boolean;
}

/**
 * Every problem of both groups, in the order the variables are listed above. A group none of whose
 * own variables is set is off and reports nothing: a portal with su10 sign-in and no sync (or the
 * reverse) is valid, and `OIDC_ISSUER` alone belongs to both, so it triggers neither.
 */
export function ssoEnvIssues(env: SsoEnv, context: SsoEnvContext): SsoEnvIssue[] {
  const issues: SsoEnvIssue[] = [];
  const value = (name: string): string => trimmed(env[name]);

  const syncOn = SYNC_OWN_NAMES.some((name) => value(name));
  if (syncOn) {
    for (const name of SYNC_REQUIRED) {
      if (!value(name)) issues.push({ group: 'sync', name, problem: 'missing' });
    }
    for (const name of ['OIDC_ISSUER', 'KC_ADMIN_API']) {
      const problem = value(name) ? urlProblem(value(name), context.isProd) : null;
      if (problem) issues.push({ group: 'sync', name, problem });
    }
  }

  const signInOn = SIGN_IN_OWN_NAMES.some((name) => value(name));
  if (signInOn) {
    for (const name of SIGN_IN_REQUIRED) {
      if (!value(name)) issues.push({ group: 'sign-in', name, problem: 'missing' });
    }
    for (const name of ['OIDC_ISSUER', 'OIDC_REDIRECT_URI', 'OIDC_POST_LOGOUT_REDIRECT_URI']) {
      const problem = value(name) ? urlProblem(value(name), context.isProd) : null;
      // The issuer is reported once, by whichever group saw it first.
      if (problem && !issues.some((i) => i.name === name && i.problem === problem)) {
        issues.push({ group: 'sign-in', name, problem });
      }
    }
    const redirect = value('OIDC_REDIRECT_URI');
    if (
      redirect &&
      context.publicOrigin &&
      !urlProblem(redirect, false) &&
      !sameOrigin(redirect, context.publicOrigin)
    ) {
      issues.push({ group: 'sign-in', name: 'OIDC_REDIRECT_URI', problem: 'origin' });
    }
    const key = value('SSO_ENCRYPTION_KEY');
    if (key && decodeBase64Strict(key)?.length !== 32) {
      issues.push({ group: 'sign-in', name: 'SSO_ENCRYPTION_KEY', problem: 'key' });
    }
  }

  // The tuning numbers and the scopes are parsed by the API whether su10 is on or not, so a bad
  // value is a refusal to start either way.
  const tuning = ssoTuningSchema.safeParse(env);
  if (!tuning.success) {
    const names = new Set(tuning.error.issues.map((issue) => String(issue.path[0])));
    for (const name of names) issues.push({ group: 'sign-in', name, problem: 'invalid' });
  }

  if (context.isProd) {
    for (const name of SECRET_NAMES) {
      const group = name === 'KC_ADMIN_CLIENT_SECRET' ? 'sync' : 'sign-in';
      if (PLACEHOLDER_RE.test(value(name))) issues.push({ group, name, problem: 'placeholder' });
    }
  }
  return issues;
}

/** Whether the sign-in group is fully set (and so on). Names only: validity is `ssoEnvIssues`. */
export function signInGroupComplete(env: SsoEnv): boolean {
  return SIGN_IN_REQUIRED.every((name) => trimmed(env[name]));
}
