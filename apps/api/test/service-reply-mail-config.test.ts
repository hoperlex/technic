import { afterAll, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../src/config';

/**
 * The API's three settings of the reply intake (ADR 0258) and their parity with the worker.
 *
 * The worker takes an EMPTY value for the default (`SERVICE_REPLY_MAIL_ACCOUNT=` is the usual way
 * to leave a setting alone, and `.env.example` says it is one). The API must read the same file the
 * same way: before this was pinned an empty account stopped the API from booting, which `deploy-auto`
 * sees as an unhealthy release. The worker's side of the same rule is in
 * `apps/worker/test/service-reply-mail.test.ts` («takes the default account for an EMPTY value too»).
 */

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

const KEYS = [
  'SERVICE_REPLY_MAIL_ACCOUNT',
  'SERVICE_REPLY_MAIL_MAX_SIZE_BYTES',
  'SERVICE_REPLY_MAIL_RAW_TTL_DAYS',
];

/** The configuration is checked at import, so a scenario is an environment plus a fresh import. */
async function loadConfig(overrides: Record<string, string> = {}): Promise<AppConfig> {
  vi.resetModules();
  Object.assign(process.env, BASE_ENV);
  for (const key of KEYS) delete process.env[key];
  Object.assign(process.env, overrides);
  const module = await import('../src/config');
  return module.config;
}

afterAll(() => {
  for (const key of KEYS) delete process.env[key];
});

describe('the API settings of the reply intake', () => {
  it('has the defaults of the plan when nothing is set', async () => {
    expect((await loadConfig()).serviceReplyMail).toEqual({
      account: 'replies',
      maxSizeBytes: 20_971_520,
      rawTtlDays: 30,
    });
  });

  it('takes the default for an EMPTY value, as the worker does, and does not stop booting', async () => {
    const config = await loadConfig({
      SERVICE_REPLY_MAIL_ACCOUNT: '',
      SERVICE_REPLY_MAIL_MAX_SIZE_BYTES: '',
      SERVICE_REPLY_MAIL_RAW_TTL_DAYS: '',
    });
    expect(config.serviceReplyMail).toEqual({
      account: 'replies',
      maxSizeBytes: 20_971_520,
      rawTtlDays: 30,
    });
  });

  it('reads the values that are set', async () => {
    const config = await loadConfig({
      SERVICE_REPLY_MAIL_ACCOUNT: 'pilot',
      SERVICE_REPLY_MAIL_MAX_SIZE_BYTES: '10485760',
      SERVICE_REPLY_MAIL_RAW_TTL_DAYS: '7',
    });
    expect(config.serviceReplyMail).toEqual({
      account: 'pilot',
      maxSizeBytes: 10_485_760,
      rawTtlDays: 7,
    });
  });

  it('still refuses a number that is not one: only the EMPTY value means «default»', async () => {
    await expect(loadConfig({ SERVICE_REPLY_MAIL_MAX_SIZE_BYTES: 'abc' })).rejects.toThrow(
      'SERVICE_REPLY_MAIL_MAX_SIZE_BYTES',
    );
  });
});
