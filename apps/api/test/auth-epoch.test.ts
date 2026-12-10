import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { importPKCS8, SignJWT } from 'jose';
import type { Principal } from '../src/auth/principal';

/**
 * The token epoch and the access token on the guard after stage 1b (ADR 0261, decisions 5 and 10).
 *
 * The epoch (`docs/maintenance-mode-plan.md`, R3 and §4.2) zeroed access by `iat` for the window of
 * technical works: a tab walked with its old access token for up to 15 minutes
 * (`ACCESS_TOKEN_TTL_SECONDS`) after data and sometimes rights had changed. The check lived in the
 * Bearer guard, and the Bearer guard is gone: since 1b a request with `Authorization: Bearer` is
 * refused with 401 whatever the token says, so there is no epoch left to compare with and nothing
 * for a stale tab to walk with. The epoch of the cookie session is decision 8 of the ADR: it revokes
 * no cookie session (`portal-session.db.test.ts` pins that on a live schema).
 *
 * What this file keeps: `verifyAccessToken` still hands out `iat` (the module goes with stage 1c,
 * not before), and the guard refuses EVERY token — one that the epoch would have killed and, which is
 * the point, one it would have let through. A guard that accepted a fresh valid token would be the
 * stage 1a guard, and the whole client floor 9 exists to make that impossible to need.
 */

/*
 * Ключи настоящие, а токены подписываются здесь же: предмет проверки — граница по `iat`, и
 * задавать `iat` произвольным `signAccessToken` не умеет (он ставит время выдачи сам). Окружение
 * готовится ДО первой загрузки `src/config` — она читает `process.env` при импорте, поэтому все
 * модули портала в этом файле грузятся динамически.
 */
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const PRIVATE_KEY_PEM = String(privateKey.export({ type: 'pkcs8', format: 'pem' }));

Object.assign(process.env, {
  NODE_ENV: 'test',
  PUBLIC_ORIGIN: 'https://portal.test',
  DATABASE_URL: 'postgres://user:pass@localhost:5432/technic_test',
  JWT_PRIVATE_KEY_PEM: PRIVATE_KEY_PEM,
  JWT_PUBLIC_KEY_PEM: String(publicKey.export({ type: 'spki', format: 'pem' })),
  COOKIE_SECRET: 'test-cookie-secret-value',
  CSRF_SECRET: 'test-csrf-secret-value',
  S3_ENDPOINT: 'https://s3.test.local',
  S3_BUCKET: 'test-bucket',
  S3_ACCESS_KEY_ID: 'test-key',
  S3_SECRET_ACCESS_KEY: 'test-secret',
  LOG_LEVEL: 'fatal',
});

const USER_ID = 'user-1';
const AUTH_VERSION = 7;

/** Учётка живая и права ни при чём: проверяется только возраст токена. */
vi.mock('../src/auth/principal', () => ({
  loadPrincipal: async (id: string) =>
    ({ id, authVersion: AUTH_VERSION, isActive: true, role: 'admin' }) as unknown as Principal,
}));

/** База в этом файле не нужна: страж отвечает раньше любого обработчика. */
vi.mock('../src/db/client', () => {
  const fail = () => Promise.reject(new Error('Страж пропустил запрос до базы'));
  const chain: unknown = new Proxy(
    {},
    {
      get: (_target, prop): unknown =>
        prop === 'then'
          ? (_resolve: unknown, reject: (e: Error) => void) =>
              reject(new Error('Страж пропустил запрос до базы'))
          : () => chain,
    },
  );
  const db = new Proxy({}, { get: () => () => chain });
  return { db, pingDb: fail, pool: { end: async () => {} } };
});

interface Harness {
  app: FastifyInstance;
  /** Токен с заданным временем выдачи; `null` — токен вовсе без `iat`. */
  token: (iat: number | null) => Promise<string>;
  /** Роундтрип боевой пары «подпись — проверка»: им проверяется, что `iat` доезжает наружу. */
  issue: () => Promise<{ token: string; verified: { iat?: number; av: number } }>;
}

/**
 * Приложение со стражем и заданной эпохой. Эпоха читается конфигурацией при импорте, поэтому
 * каждый сценарий — своя загрузка модулей: два значения нужны в одном прогоне, а перезапускать
 * процесс ради переменной окружения нечем.
 */
async function harness(epochSince: number): Promise<Harness> {
  process.env.AUTH_EPOCH_SINCE = String(epochSince);
  vi.resetModules();
  const { config } = await import('../src/config');
  const { errorHandler } = await import('../src/lib/error-handler');
  const { signAccessToken, verifyAccessToken } = await import('../src/auth/tokens');
  const authPlugin = (await import('../src/auth/plugin')).default;

  const app = Fastify({ logger: false });
  app.setErrorHandler(errorHandler);
  await app.register(authPlugin);
  app.get('/api/v1/probe', { preHandler: app.authenticate }, async (req) => ({
    id: req.principal?.id,
  }));
  await app.ready();

  const key = await importPKCS8(PRIVATE_KEY_PEM, 'EdDSA');
  const token = async (iat: number | null): Promise<string> => {
    const jwt = new SignJWT({ role: 'admin', av: AUTH_VERSION })
      .setProtectedHeader({ alg: 'EdDSA', kid: config.auth.kid })
      .setSubject(USER_ID)
      .setIssuer(config.auth.issuer)
      .setAudience(config.auth.audience)
      .setExpirationTime('15m');
    // `null` — не «ноль», а отсутствие утверждения: именно такой токен и проверяется отдельно.
    if (iat !== null) jwt.setIssuedAt(iat);
    return jwt.sign(key);
  };

  return {
    app,
    token,
    issue: async () => {
      const signed = await signAccessToken({ sub: USER_ID, role: 'admin', av: AUTH_VERSION });
      return { token: signed, verified: await verifyAccessToken(signed) };
    },
  };
}

let current: Harness | undefined;

async function withEpoch(epochSince: number): Promise<Harness> {
  current = await harness(epochSince);
  return current;
}

afterEach(async () => {
  await current?.app.close();
  current = undefined;
  delete process.env.AUTH_EPOCH_SINCE;
});

const probe = (app: FastifyInstance, token: string) =>
  app.inject({
    method: 'GET',
    url: '/api/v1/probe',
    headers: { authorization: `Bearer ${token}` },
  });

describe('verifyAccessToken hands out the issue time', () => {
  it('`iat` reaches the caller and equals the time of signing', async () => {
    const { issue } = await withEpoch(0);
    const before = Math.floor(Date.now() / 1000);
    const { verified } = await issue();
    const after = Math.floor(Date.now() / 1000);

    expect(typeof verified.iat).toBe('number');
    expect(verified.iat).toBeGreaterThanOrEqual(before);
    expect(verified.iat).toBeLessThanOrEqual(after);
    // The rest of the payload was not lost on the way.
    expect(verified.av).toBe(AUTH_VERSION);
  });
});

describe('a Bearer token is refused whatever the epoch says', () => {
  const EPOCH = 1_757_000_000;

  /**
   * The refusal has a code of its own, `bearer_refused`, and the deploy smoke of the runbook greps
   * the raw body for `"code":"bearer_refused"`, so the wire form is pinned here and not only the
   * parsed field. The plain `unauthorized` stays for a request with no credentials at all.
   */
  const expectRefused = (res: { statusCode: number; body: string }, label?: string) => {
    expect(res.statusCode, label).toBe(401);
    expect(res.body, label).toContain('"code":"bearer_refused"');
  };

  it('a token older than the epoch, at the epoch second, younger, undated: all 401', async () => {
    const { app, token } = await withEpoch(EPOCH);
    for (const iat of [EPOCH - 1, EPOCH, EPOCH + 1, null]) {
      const res = await probe(app, await token(iat));
      expectRefused(res, `iat ${String(iat)}`);
      expect(res.json<{ code: string }>().code).toBe('bearer_refused');
    }
  });

  it('a fresh, perfectly valid token is a 401 with the epoch raised a minute ago', async () => {
    // What used to pass after a window was lifted: the epoch is in place and the token is newer.
    const { app, issue } = await withEpoch(Math.floor(Date.now() / 1000) - 60);
    const { token } = await issue();
    expectRefused(await probe(app, token));
  });

  it('with no epoch at all (the default) the answer is the same', async () => {
    const { app, issue, token } = await withEpoch(0);
    expectRefused(await probe(app, (await issue()).token));
    // `iat = 0` and a missing `iat` were the default's special cases; they are not special any more.
    expectRefused(await probe(app, await token(0)));
    expectRefused(await probe(app, await token(null)));
  });

  it('a request with no credentials at all is the same plain 401', async () => {
    const { app } = await withEpoch(0);
    const res = await app.inject({ method: 'GET', url: '/api/v1/probe' });
    expect(res.statusCode).toBe(401);
    expect(res.json<{ code: string }>().code).toBe('unauthorized');
  });

  it('a malformed token does not matter either: the header alone decides', async () => {
    const { app } = await withEpoch(0);
    expectRefused(await probe(app, 'not-a-token'));
    expectRefused(await probe(app, ''));
  });
});
