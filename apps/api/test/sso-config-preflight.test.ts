import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  SSO_CONFIG_PASS_MARKER,
  SSO_CONFIG_REFUSED_MARKER,
  ssoConfigReport,
} from '../src/lib/sso-env-report';

/**
 * The deploy preflight of the su10 variables (ADR 0266, stage 3): the same verdict the API gives at
 * start, asked before anything is replaced, from the candidate image, without a network.
 *
 * The property that matters most is the one a deploy log needs: **no value is ever printed** — the
 * variables include a client secret and the encryption key.
 */

const KEY = Buffer.alloc(32, 9).toString('base64');
const SECRET = 'client-secret-must-never-be-printed';
const SIGN_IN = {
  NODE_ENV: 'production',
  PUBLIC_ORIGIN: 'https://portal.test',
  OIDC_ISSUER: 'https://sso.example.invalid/realms/test',
  OIDC_CLIENT_ID: 'portal',
  OIDC_CLIENT_SECRET: SECRET,
  OIDC_REDIRECT_URI: 'https://portal.test/api/auth/oidc/callback',
  OIDC_POST_LOGOUT_REDIRECT_URI: 'https://portal.test/login',
  SSO_ENCRYPTION_KEY: KEY,
};
const SYNC = {
  KC_ADMIN_API: 'https://sso.example.invalid/admin/realms/test',
  KC_ADMIN_CLIENT_ID: 'sync-client',
  KC_ADMIN_CLIENT_SECRET: 'sync-secret-must-never-be-printed',
  KC_ACCESS_GROUP: 'access-group',
};

const lastLine = (lines: string[]): string => lines[lines.length - 1]!;

describe('check:sso-config', () => {
  it('passes with su10 off, with each group alone, and with both', () => {
    for (const env of [
      { NODE_ENV: 'production', PUBLIC_ORIGIN: 'https://portal.test' },
      SIGN_IN,
      { ...SYNC, OIDC_ISSUER: SIGN_IN.OIDC_ISSUER, PUBLIC_ORIGIN: SIGN_IN.PUBLIC_ORIGIN },
      { ...SIGN_IN, ...SYNC },
    ]) {
      const report = ssoConfigReport(env);
      expect(report.exitCode).toBe(0);
      expect(lastLine(report.lines)).toBe(SSO_CONFIG_PASS_MARKER);
    }
  });

  it('refuses a partial group, names the variables and prints no value', () => {
    const report = ssoConfigReport({
      ...SIGN_IN,
      OIDC_REDIRECT_URI: '',
      SSO_ENCRYPTION_KEY: '',
      ...SYNC,
      KC_ACCESS_GROUP: '',
    });

    expect(report.exitCode).toBe(3);
    expect(lastLine(report.lines)).toBe(SSO_CONFIG_REFUSED_MARKER);
    const text = report.lines.join('\n');
    expect(text).toContain('OIDC_REDIRECT_URI');
    expect(text).toContain('SSO_ENCRYPTION_KEY');
    expect(text).toContain('KC_ACCESS_GROUP');
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain('sync-secret-must-never-be-printed');
    expect(text).not.toContain('sso.example.invalid');
  });

  it('refuses a malformed address, a foreign redirect origin, a short key and a placeholder', () => {
    const text = ssoConfigReport({
      ...SIGN_IN,
      OIDC_ISSUER: 'http://sso.example.invalid/realms/test',
      OIDC_REDIRECT_URI: 'https://elsewhere.test/api/auth/oidc/callback',
      OIDC_POST_LOGOUT_REDIRECT_URI: 'not a url',
      SSO_ENCRYPTION_KEY: Buffer.alloc(8, 1).toString('base64'),
      OIDC_CLIENT_SECRET: 'CHANGE_ME',
    }).lines.join('\n');

    expect(text).toMatch(/OIDC_ISSUER .*https/);
    expect(text).toMatch(/OIDC_REDIRECT_URI .*PUBLIC_ORIGIN/);
    expect(text).toMatch(/OIDC_POST_LOGOUT_REDIRECT_URI .*абсолютный адрес/);
    expect(text).toMatch(/SSO_ENCRYPTION_KEY .*32 байта/);
    expect(text).toMatch(/OIDC_CLIENT_SECRET .*CHANGE_ME/);
  });

  it('refuses the tuning values the API would refuse to start with, and accepts blanks and defaults', () => {
    for (const bad of [
      { OIDC_RECHECK_SEC: 'abc' },
      { OIDC_RECHECK_SEC: '0' },
      { OIDC_ACTIVITY_WINDOW_SEC: '-5' },
      { OIDC_MAX_OFFLINE_SEC: '1.5' },
      // Without `openid` Keycloak answers a plain OAuth2 token and no id_token: every sign-in fails.
      { OIDC_SCOPES: 'email profile' },
      { OIDC_SCOPES: 'openid_connect email' },
    ]) {
      const report = ssoConfigReport({ ...SIGN_IN, ...bad });
      expect(report.exitCode, JSON.stringify(bad)).toBe(3);
      expect(report.lines.join('\n')).toContain(Object.keys(bad)[0]!);
    }
    // The same parse runs with su10 off: a bad number stops the API either way.
    expect(
      ssoConfigReport({
        NODE_ENV: 'production',
        PUBLIC_ORIGIN: 'https://portal.test',
        OIDC_RECHECK_SEC: 'x',
      }).exitCode,
    ).toBe(3);
    for (const good of [
      { OIDC_RECHECK_SEC: '' },
      { OIDC_RECHECK_SEC: '  ' },
      { OIDC_RECHECK_SEC: '120', OIDC_ACTIVITY_WINDOW_SEC: '900', OIDC_MAX_OFFLINE_SEC: '7200' },
      { OIDC_SCOPES: '' },
      { OIDC_SCOPES: 'profile openid email' },
    ]) {
      expect(ssoConfigReport({ ...SIGN_IN, ...good }).exitCode, JSON.stringify(good)).toBe(0);
    }
  });

  it('the script prints the marker and exits with the code the deploy reads', () => {
    const script = fileURLToPath(new URL('../scripts/sso-config-check.ts', import.meta.url));
    const run = (env: Record<string, string>) =>
      spawnSync(process.execPath, ['--import', 'tsx', script], {
        env: { PATH: process.env.PATH ?? '', ...env },
        encoding: 'utf8',
      });

    const good = run(SIGN_IN);
    expect(good.status).toBe(0);
    expect(good.stdout.trim().split('\n').pop()).toBe(SSO_CONFIG_PASS_MARKER);

    const bad = run({ ...SIGN_IN, SSO_ENCRYPTION_KEY: '' });
    expect(bad.status).toBe(3);
    expect(bad.stdout.trim().split('\n').pop()).toBe(SSO_CONFIG_REFUSED_MARKER);
    expect(bad.stdout).not.toContain(SECRET);
  });
});
