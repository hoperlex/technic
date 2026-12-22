import { afterAll, describe, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import type { AppConfig } from '../src/config';
import { REQUIRED_CLIENT_FLOOR } from '../src/lib/client-floor';

/**
 * The su10 variables at startup (ADR 0266, stage 2; plan A2): two groups, each all-or-nothing, no
 * mode switch.
 *
 * What these guard is the quiet failure. A half-configured sync would start, read nothing and say
 * nothing until the first person granted access did not appear in the tab «Заявки на доступ», so a
 * partial group stops the API at start and names what is missing, like the SMTP group does. The
 * other way round matters as much: a portal with su10 sign-in and no sync (or the reverse) must not
 * be refused because of the other group's variables.
 *
 * The message is the whole tool of whoever reads a failed start, so it is asserted with its text.
 */

const PRODUCTION_FILE = fileURLToPath(new URL('../package.json', import.meta.url));
const PAIR_TAIL = 'PZTBoyoWVGA9Kdz2ZLcA';

const BASE_ENV: Record<string, string> = {
  NODE_ENV: 'test',
  PUBLIC_ORIGIN: 'https://portal.test',
  DATABASE_URL: 'postgres://user:pass@localhost:5432/technic_test',
  JWT_PUBLIC_KEY_PEM: '-----BEGIN PUBLIC KEY-----\ntest\n-----END PUBLIC KEY-----',
  COOKIE_SECRET: 'test-cookie-secret-value',
  CSRF_SECRET: 'test-csrf-secret-value',
  S3_ENDPOINT: 'https://s3.test.local',
  S3_BUCKET: 'test-bucket',
  S3_ACCESS_KEY_ID: 'test-key',
  S3_SECRET_ACCESS_KEY: 'test-secret',
  LOG_LEVEL: 'fatal',
};

const SSO_NAMES = [
  'OIDC_ISSUER',
  'OIDC_CLIENT_ID',
  'OIDC_CLIENT_SECRET',
  'OIDC_REDIRECT_URI',
  'OIDC_POST_LOGOUT_REDIRECT_URI',
  'OIDC_SCOPES',
  'OIDC_ACCESS_ROLE',
  'OIDC_RECHECK_SEC',
  'OIDC_ACTIVITY_WINDOW_SEC',
  'OIDC_MAX_OFFLINE_SEC',
  'SSO_ENCRYPTION_KEY',
  'SSO_ENTRY_ORIGINS',
  'KC_ADMIN_API',
  'KC_ADMIN_CLIENT_ID',
  'KC_ADMIN_CLIENT_SECRET',
  'KC_ACCESS_GROUP',
  'KC_ACCESS_SYNC_INTERVAL_SEC',
  'PGSSLROOTCERT',
  'SMARTCAPTCHA_CLIENT_KEY',
  'SMARTCAPTCHA_SERVER_KEY',
  'MIN_CLIENT_CONTRACT',
];

const SYNC_GROUP = {
  OIDC_ISSUER: 'https://sso.example.invalid/realms/test',
  KC_ADMIN_API: 'https://sso.example.invalid/admin/realms/test',
  KC_ADMIN_CLIENT_ID: 'sync-client',
  KC_ADMIN_CLIENT_SECRET: 'sync-secret-value',
  KC_ACCESS_GROUP: 'access-group',
};

const SIGN_IN_GROUP = {
  OIDC_ISSUER: SYNC_GROUP.OIDC_ISSUER,
  OIDC_CLIENT_ID: 'portal',
  OIDC_CLIENT_SECRET: 'client-secret-value',
  OIDC_REDIRECT_URI: 'https://portal.test/api/auth/oidc/callback',
  OIDC_POST_LOGOUT_REDIRECT_URI: 'https://portal.test/login',
  SSO_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
};

/** The config is validated at import, so a scenario is its own environment and its own import. */
async function loadConfig(overrides: Record<string, string> = {}): Promise<AppConfig> {
  vi.resetModules();
  for (const name of SSO_NAMES) delete process.env[name];
  Object.assign(process.env, BASE_ENV, overrides);
  return (await import('../src/config')).config;
}

afterAll(() => {
  process.env.NODE_ENV = 'test';
  for (const name of SSO_NAMES) delete process.env[name];
});

describe('the su10 variables in the configuration', () => {
  it('without any of them everything is off and the defaults stand', async () => {
    const config = await loadConfig();

    expect(config.sso.sync.enabled).toBe(false);
    expect(config.sso.oidc.configured).toBe(false);
    expect(config.sso.sync.intervalSec).toBe(300);
    expect(config.sso.oidc).toMatchObject({
      scopes: 'openid email profile',
      accessRole: 'access',
      recheckSec: 300,
      activityWindowSec: 1800,
      maxOfflineSec: 3600,
      entryOrigins: [],
    });
  });

  it('the whole sync group turns the sync on', async () => {
    const config = await loadConfig({ ...SYNC_GROUP, KC_ACCESS_SYNC_INTERVAL_SEC: '120' });

    expect(config.sso.sync).toEqual({
      enabled: true,
      issuer: SYNC_GROUP.OIDC_ISSUER,
      adminApi: SYNC_GROUP.KC_ADMIN_API,
      clientId: 'sync-client',
      clientSecret: 'sync-secret-value',
      group: 'access-group',
      intervalSec: 120,
    });
    // Sign-in is a group of its own: the sync does not switch it on.
    expect(config.sso.oidc.configured).toBe(false);
  });

  it('a partial sync group stops the start and names every missing variable', async () => {
    await expect(loadConfig({ KC_ADMIN_API: SYNC_GROUP.KC_ADMIN_API })).rejects.toThrow(
      /заполните OIDC_ISSUER, KC_ADMIN_CLIENT_ID, KC_ADMIN_CLIENT_SECRET, KC_ACCESS_GROUP/,
    );
    await expect(
      loadConfig({ ...SYNC_GROUP, KC_ADMIN_CLIENT_SECRET: '', KC_ACCESS_GROUP: '   ' }),
    ).rejects.toThrow(/заполните KC_ADMIN_CLIENT_SECRET, KC_ACCESS_GROUP\./);
  });

  it('strips one trailing slash of the issuer, the key of every link', async () => {
    const config = await loadConfig({
      ...SYNC_GROUP,
      OIDC_ISSUER: `${SYNC_GROUP.OIDC_ISSUER}/`,
    });

    expect(config.sso.sync.issuer).toBe(SYNC_GROUP.OIDC_ISSUER);
    expect(config.sso.oidc.issuer).toBe(SYNC_GROUP.OIDC_ISSUER);
  });

  it('the issuer alone is not a partial sync group: sign-in without a sync is a valid portal', async () => {
    const config = await loadConfig({ OIDC_ISSUER: SYNC_GROUP.OIDC_ISSUER });

    expect(config.sso.sync.enabled).toBe(false);
  });

  it('every sign-in variable together makes sign-in configured', async () => {
    const config = await loadConfig(SIGN_IN_GROUP);

    expect(config.sso.oidc.configured).toBe(true);
    // A portal with sign-in and no sync starts: the groups are independent.
    expect(config.sso.sync.enabled).toBe(false);
  });

  it('a partial sign-in group stops the start and names every missing variable', async () => {
    await expect(loadConfig({ ...SIGN_IN_GROUP, SSO_ENCRYPTION_KEY: '' })).rejects.toThrow(
      /Вход через su10 включается целиком или не включается вовсе: заполните SSO_ENCRYPTION_KEY\./,
    );
    await expect(loadConfig({ OIDC_CLIENT_ID: 'portal' })).rejects.toThrow(
      /заполните OIDC_ISSUER, OIDC_CLIENT_SECRET, OIDC_REDIRECT_URI, OIDC_POST_LOGOUT_REDIRECT_URI, SSO_ENCRYPTION_KEY/,
    );
  });

  it('refuses scopes without openid and tuning numbers that are not positive integers', async () => {
    await expect(loadConfig({ ...SIGN_IN_GROUP, OIDC_SCOPES: 'email profile' })).rejects.toThrow(
      /OIDC_SCOPES/,
    );
    await expect(loadConfig({ ...SIGN_IN_GROUP, OIDC_RECHECK_SEC: '0' })).rejects.toThrow(
      /OIDC_RECHECK_SEC/,
    );
    expect((await loadConfig({ ...SIGN_IN_GROUP, OIDC_SCOPES: 'openid' })).sso.oidc.scopes).toBe(
      'openid',
    );
  });

  it('the redirect URI must live on PUBLIC_ORIGIN, and the key must be 32 bytes of base64', async () => {
    await expect(
      loadConfig({
        ...SIGN_IN_GROUP,
        OIDC_REDIRECT_URI: 'https://elsewhere.test/api/auth/oidc/callback',
      }),
    ).rejects.toThrow(
      /OIDC_REDIRECT_URI должен начинаться с PUBLIC_ORIGIN \(https:\/\/portal.test\)/,
    );
    await expect(
      loadConfig({ ...SIGN_IN_GROUP, SSO_ENCRYPTION_KEY: Buffer.alloc(16, 1).toString('base64') }),
    ).rejects.toThrow(/SSO_ENCRYPTION_KEY должен быть ровно 32 байтами в base64/);
    await expect(
      loadConfig({ ...SIGN_IN_GROUP, SSO_ENCRYPTION_KEY: 'not base64 at all!' }),
    ).rejects.toThrow(/SSO_ENCRYPTION_KEY должен быть ровно 32 байтами/);
  });

  it('a trailing slash of the issuer is stripped, and the entry origins default to its origin', async () => {
    const config = await loadConfig({
      ...SIGN_IN_GROUP,
      OIDC_ISSUER: `${SIGN_IN_GROUP.OIDC_ISSUER}/`,
    });

    expect(config.sso.oidc.issuer).toBe(SIGN_IN_GROUP.OIDC_ISSUER);
    expect(config.sso.oidc.entryOrigins).toEqual(['https://sso.example.invalid']);
  });

  it('blank values count as unset, and an empty number takes its default', async () => {
    const config = await loadConfig({
      OIDC_ISSUER: '  ',
      KC_ADMIN_API: '',
      OIDC_RECHECK_SEC: '',
      KC_ACCESS_SYNC_INTERVAL_SEC: '',
      OIDC_SCOPES: '',
    });

    expect(config.sso.sync.enabled).toBe(false);
    expect(config.sso.oidc.issuer).toBe('');
    expect(config.sso.oidc.recheckSec).toBe(300);
    expect(config.sso.sync.intervalSec).toBe(300);
    expect(config.sso.oidc.scopes).toBe('openid email profile');
  });

  it('the entry origins are split and trimmed', async () => {
    const config = await loadConfig({
      SSO_ENTRY_ORIGINS: ' https://a.example.test , https://b.example.test ,',
    });

    expect(config.sso.oidc.entryOrigins).toEqual([
      'https://a.example.test',
      'https://b.example.test',
    ]);
  });

  it('refuses an address that is not one, and an interval below the floor', async () => {
    await expect(loadConfig({ ...SYNC_GROUP, KC_ADMIN_API: 'not a url' })).rejects.toThrow(
      /KC_ADMIN_API должен быть абсолютным адресом/,
    );
    await expect(loadConfig({ ...SYNC_GROUP, KC_ACCESS_SYNC_INTERVAL_SEC: '5' })).rejects.toThrow(
      /KC_ACCESS_SYNC_INTERVAL_SEC/,
    );
  });

  it('in production a secret left as a placeholder, or an address without https, stops the start', async () => {
    await expect(
      loadConfig({ NODE_ENV: 'production', ...SYNC_GROUP, KC_ADMIN_CLIENT_SECRET: 'CHANGE_ME' }),
    ).rejects.toThrow(/Секрет KC_ADMIN_CLIENT_SECRET содержит placeholder/);

    const production = {
      NODE_ENV: 'production',
      PGSSLROOTCERT: PRODUCTION_FILE,
      SMARTCAPTCHA_CLIENT_KEY: `ysc1_${PAIR_TAIL}client`,
      SMARTCAPTCHA_SERVER_KEY: `ysc2_${PAIR_TAIL}server`,
      MIN_CLIENT_CONTRACT: String(REQUIRED_CLIENT_FLOOR),
    };
    await expect(
      loadConfig({
        ...production,
        ...SYNC_GROUP,
        KC_ADMIN_API: 'http://sso.example.invalid/admin/realms/test',
      }),
    ).rejects.toThrow(/KC_ADMIN_API в production должен начинаться с https/);
    expect((await loadConfig({ ...production, ...SYNC_GROUP })).sso.sync.enabled).toBe(true);
  });
});
