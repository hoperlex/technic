import { beforeAll, describe, expect, it } from 'vitest';

/**
 * The print converter starts with only what a program needs, not with the API's environment. The
 * API's carries database URLs, storage keys and session secrets; an office suite parsing a document
 * has no use for them, and a flaw in it would hand them over.
 */

// The module reads the configuration on import, hence the environment and the deferred import.
import type * as OfficePdf from '../src/services/office-pdf';

let converterEnv: typeof OfficePdf.converterEnv;

beforeAll(async () => {
  Object.assign(process.env, {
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
  });
  ({ converterEnv } = await import('../src/services/office-pdf'));
}, 60_000);

describe('converterEnv', () => {
  it('keeps what a program needs to start and drops the API secrets', () => {
    const env = converterEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/root',
      LANG: 'C.UTF-8',
      TZ: 'Europe/Moscow',
      DATABASE_URL: 'postgres://secret',
      DATABASE_MIGRATION_URL: 'postgres://ddl-secret',
      S3_SECRET_ACCESS_KEY: 'secret',
      COOKIE_SECRET: 'secret',
      SMARTCAPTCHA_SERVER_KEY: 'secret',
      INTERNAL_API_TOKEN: 'secret',
    });

    expect(env).toEqual({
      PATH: '/usr/bin:/bin',
      HOME: '/root',
      LANG: 'C.UTF-8',
      TZ: 'Europe/Moscow',
    });
  });
});
