import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import {
  installSignInStand,
  realmUser,
  type SignInStand,
  type TokenBending,
} from './sso-signin-kit';
import { ssoSignInEnvironment } from './sso-test-kit';

/**
 * Verification of the tokens (ADR 0266, stage 3), without a database: what `verifyAccessToken` and
 * `verifyIdToken` accept and refuse, asked of tokens signed by a local RS256 key set.
 *
 * The case that matters most for the people is the quiet one: Keycloak's audience resolve puts the
 * portal into `aud` only for a user who HOLDS one of its roles, so the access token of a person
 * without `auto:access` has an `aud` that lacks `auto`. That is «no access» (a page, a 403), not a
 * broken token — and the opposite combination, a role with an `aud` that lacks the client, can only be
 * a forgery or a mapper gone wrong.
 */

const RUN = randomUUID().slice(0, 8);
const ENV = {
  OIDC_ISSUER: `https://sso.example.invalid/realms/verify-${RUN}`,
  ...ssoSignInEnvironment(RUN),
};

let stand: SignInStand;
let oidc: typeof OidcNs;

/** The tokens the code grant of the stand-in returns for a user, with the given bendings. */
async function tokensFor(
  user: ReturnType<typeof realmUser>,
  access: TokenBending = {},
  id: TokenBending = {},
) {
  const verifier = 'v'.repeat(43);
  const url = new URL(`${ENV.OIDC_ISSUER}/protocol/openid-connect/auth`);
  url.searchParams.set('nonce', 'nonce-1');
  // The stand checks PKCE, so the challenge is the verifier's, built the way the client builds it.
  url.searchParams.set('code_challenge', createHash('sha256').update(verifier).digest('base64url'));
  stand.nextCode = { access, id, omitRefreshToken: false };
  return oidc.exchangeCode(stand.authorize(url.toString(), user), verifier);
}

beforeAll(async () => {
  const { publicKey } = generateKeyPairSync('ed25519');
  Object.assign(process.env, {
    NODE_ENV: 'test',
    PUBLIC_ORIGIN: 'http://localhost:5173',
    DATABASE_URL: 'postgres://user:pass@localhost:5432/technic_test',
    JWT_PUBLIC_KEY_PEM: String(publicKey.export({ type: 'spki', format: 'pem' })),
    COOKIE_SECRET: 'test-cookie-secret-value',
    CSRF_SECRET: 'test-csrf-secret-value',
    S3_ENDPOINT: 'https://s3.test.local',
    S3_BUCKET: 'test-bucket',
    S3_ACCESS_KEY_ID: 'test-key',
    S3_SECRET_ACCESS_KEY: 'test-secret',
    LOG_LEVEL: 'fatal',
    ...ENV,
  });
  stand = await installSignInStand(ENV);
  oidc = await import('../src/services/sso/oidc');
  oidc.resetOidcStateForTests();
  await oidc.ensureDiscovery();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe('the access token', () => {
  it('a user with the role: aud names the client, hasAccess', async () => {
    const user = realmUser();
    const tokens = await tokensFor(user);

    expect(await oidc.verifyAccessToken(tokens.accessToken)).toMatchObject({
      subject: user.sub,
      hasAccess: true,
    });
  });

  it.each([
    ['an empty role list', []],
    ['no resource_access at all', null],
  ])(
    'a user without the role (%s): aud lacks the client and that is «no access», not a failure',
    async (_n, roles) => {
      const user = realmUser({ roles });
      const tokens = await tokensFor(user);

      const claims = await oidc.verifyAccessToken(tokens.accessToken);

      expect(claims).toMatchObject({ subject: user.sub, hasAccess: false });
    },
  );

  it('a role with an aud that lacks the client is a token that contradicts itself: invalid', async () => {
    const tokens = await tokensFor(realmUser(), { aud: 'account' });

    await expect(oidc.verifyAccessToken(tokens.accessToken)).rejects.toMatchObject({
      kind: 'invalid_token',
    });
  });

  it.each<[string, TokenBending]>([
    ['a foreign azp', { azp: 'another-client' }],
    ['a forged issuer', { iss: 'https://evil.example/realms/x' }],
    ['an expired token', { expiresIn: -600 }],
    ['a foreign signature', { foreignKey: true }],
    ['a sub that is not a UUID', { sub: 'not-a-uuid' }],
    ['no exp', { omit: ['exp'] }],
    ['no iat', { omit: ['iat'] }],
  ])('%s is refused even for a user without the role', async (_name, bending) => {
    // The role-less shape is the permissive one: whatever else is wrong must still stop it.
    const tokens = await tokensFor(realmUser({ roles: [] }), bending);

    await expect(oidc.verifyAccessToken(tokens.accessToken)).rejects.toMatchObject({
      kind: 'invalid_token',
    });
  });
});

describe('the id_token', () => {
  it('needs the client in aud, whatever the role', async () => {
    const tokens = await tokensFor(realmUser(), {}, { aud: 'account' });

    await expect(oidc.verifyIdToken(tokens.idToken!, 'nonce-1')).rejects.toMatchObject({
      kind: 'invalid_token',
    });
  });

  it('is accepted for a user without the role (its aud is always the client), and checks the nonce', async () => {
    const user = realmUser({ roles: [] });
    const tokens = await tokensFor(user);

    await expect(oidc.verifyIdToken(tokens.idToken!, 'nonce-1')).resolves.toMatchObject({
      subject: user.sub,
    });
    await expect(oidc.verifyIdToken(tokens.idToken!, 'another')).rejects.toMatchObject({
      kind: 'invalid_token',
    });
  });

  it('refuses a token without exp or iat', async () => {
    const noExp = await tokensFor(realmUser(), {}, { omit: ['exp'] });
    const noIat = await tokensFor(realmUser(), {}, { omit: ['iat'] });

    await expect(oidc.verifyIdToken(noExp.idToken!, 'nonce-1')).rejects.toMatchObject({
      kind: 'invalid_token',
    });
    await expect(oidc.verifyIdToken(noIat.idToken!, 'nonce-1')).rejects.toMatchObject({
      kind: 'invalid_token',
    });
  });
});
