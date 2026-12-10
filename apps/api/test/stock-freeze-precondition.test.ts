import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';

import type { AppConfig } from '../src/config';

/**
 * The client floor precondition of production startup (ADR 0226). It began as the precondition of
 * release 2 "Заморозка" (`docs/auto-part-receipts-plan.md`, R22, R23: "floor 3 first, then the
 * freeze") and is the same mechanism for every later raise of `REQUIRED_CLIENT_FLOOR`.
 *
 * WHAT IS GUARDED HERE. The order "floor first, release second" used to rest on the text of a plan,
 * and text does not execute. Breaking it is not a failure anyone sees: a release rolled out too
 * early answers open tabs without what the old bundle reads, and the person sees a white screen
 * without knowing the cause is stale static files. The floor turns that into an honest 426 "reload
 * the page".
 *
 * Three separate claims, each breaking on its own:
 *   1. in production a floor below the requirement FAILS startup: otherwise a rollout is declared
 *      done on a green health check and the precondition stays a good intention;
 *   2. a floor at or above the requirement is accepted: the check must not demand EQUALITY, the
 *      floor rises release after release and the next raise must not break this same code;
 *   3. outside production nothing is checked: dev and tests leave `MIN_CLIENT_CONTRACT` unset
 *      (default 1), there are no old tabs, and a `pnpm dev` that fails on a rollout precondition
 *      would stop everyone's development at once.
 *
 * The refusal text is asserted as much as the throw: it is the whole tool, because a person whose
 * API did not come up sees only it, and what they need is not "what is wrong" but "what to run".
 */

/**
 * The floor this release requires, pinned as a literal and deliberately not imported from
 * `REQUIRED_CLIENT_FLOOR`: a copy that follows the constant would keep passing after the constant
 * was lowered by mistake, and this number is what the refusal must name. 9 is the floor of stage 1b
 * of the portal cookie session (ADR 0261, decision 10): the server refuses Bearer, so a tab below
 * contract 9 must reload into the cookie client. 8 was the floor of release 1B of "Не работал"
 * (ADR 0244). Raising `REQUIRED_CLIENT_FLOOR` means raising this number in the same commit.
 */
const REQUIRED_FLOOR = 9;

/**
 * An existing file for `PGSSLROOTCERT`: production configuration demands it before it reaches the
 * floor, and without it the production scenario would be asserting some other message.
 */
const EXISTING_FILE = fileURLToPath(new URL('../package.json', import.meta.url));

/** The captcha key pair is also required in production and also checked before the floor. */
const CAPTCHA_PAIR_TAIL = 'PZTBoyoWVGA9Kdz2ZLcA';
const CAPTCHA_CLIENT_KEY = `ysc1_${CAPTCHA_PAIR_TAIL}client`;
const CAPTCHA_SERVER_KEY = `ysc2_${CAPTCHA_PAIR_TAIL}server`;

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

/** Everything a scenario sets itself: cleaned between cases so that they do not inherit. */
const SCENARIO_KEYS = [
  'MIN_CLIENT_CONTRACT',
  'PGSSLROOTCERT',
  'SMARTCAPTCHA_CLIENT_KEY',
  'SMARTCAPTCHA_SERVER_KEY',
];

/**
 * Configuration is validated when `src/config.ts` is imported, so a scenario is its own environment
 * plus its own module load. A failing scenario does not "return an error" here, it fails the import
 * itself, exactly as it would fail the API start.
 */
async function loadConfig(overrides: Record<string, string> = {}): Promise<AppConfig> {
  vi.resetModules();
  Object.assign(process.env, BASE_ENV);
  for (const key of SCENARIO_KEYS) delete process.env[key];
  Object.assign(process.env, overrides);
  const module = await import('../src/config');
  return module.config;
}

/** The environment is shared by the whole run: a leftover `NODE_ENV=production` would break neighbours. */
afterAll(() => {
  process.env.NODE_ENV = 'test';
  for (const key of SCENARIO_KEYS) delete process.env[key];
});

/** Production without a floor: every other value production requires is set, only the floor is at issue. */
const PROD_ENV: Record<string, string> = {
  NODE_ENV: 'production',
  PGSSLROOTCERT: EXISTING_FILE,
  SMARTCAPTCHA_CLIENT_KEY: CAPTCHA_CLIENT_KEY,
  SMARTCAPTCHA_SERVER_KEY: CAPTCHA_SERVER_KEY,
};

describe('предусловие «Заморозки»: пол версии клиента', () => {
  /**
   * One below the requirement, not far below it: with the requirement at 9 a floor of 2 would no
   * longer touch the boundary that matters ("not below", not "equal").
   *
   * It is the first case of the file, so it pays for the cold import of the whole application
   * module graph: a few seconds when the host is quiet and over the 5 s default when it is loaded,
   * which timed it out without any change in the rule it asserts. The explicit timeout is for that
   * import only; the refusal itself is synchronous.
   */
  it('в production пол на единицу ниже требуемого валит старт и называет команду, а не условие', async () => {
    const error = await loadConfig({
      ...PROD_ENV,
      MIN_CLIENT_CONTRACT: String(REQUIRED_FLOOR - 1),
    }).then(
      () => null,
      (e: unknown) => e as Error,
    );

    expect(error).toBeInstanceOf(Error);
    // The whole command with its number: "raise the floor" without it sends the person to read the plan.
    expect(error?.message).toMatch(new RegExp(`deploy-auto --client-floor=${REQUIRED_FLOOR}\\b`));
    expect(error?.message).toMatch(new RegExp(`MIN_CLIENT_CONTRACT >= ${REQUIRED_FLOOR}\\b`));
  }, 30_000);

  /**
   * The default is the likeliest way to roll a release out too early: nobody touched the floor,
   * `prod.env` knows nothing about it, and phase A looks like "all is well".
   */
  it('в production пол по умолчанию (1) валит старт', async () => {
    await expect(loadConfig(PROD_ENV)).rejects.toThrow(
      new RegExp(`deploy-auto --client-floor=${REQUIRED_FLOOR}\\b`),
    );
  });

  it('в production пол ровно по требованию поднимается', async () => {
    const config = await loadConfig({
      ...PROD_ENV,
      MIN_CLIENT_CONTRACT: String(REQUIRED_FLOOR),
    });

    expect(config.clientGate.minContract).toBe(REQUIRED_FLOOR);
  });

  /**
   * The floor rises release after release and the next raise need not break this code: the
   * requirement is "not below", not "exactly".
   */
  it('в production пол выше требуемого поднимается', async () => {
    const config = await loadConfig({
      ...PROD_ENV,
      MIN_CLIENT_CONTRACT: String(REQUIRED_FLOOR + 2),
    });

    expect(config.clientGate.minContract).toBe(REQUIRED_FLOOR + 2);
  });

  it('вне production пол не задан и старт не трогается', async () => {
    const config = await loadConfig();

    expect(config.isProd).toBe(false);
    expect(config.clientGate.minContract).toBe(1);
  });

  /** A dev with an explicitly low floor is no reason to fail either: the precondition is about rollout, not startup. */
  it('вне production низкий пол не мешает', async () => {
    const config = await loadConfig({ MIN_CLIENT_CONTRACT: '1' });

    expect(config.clientGate.minContract).toBe(1);
  });
});
