import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createKcAdminClient,
  KcAdminError,
  KC_MEMBERS_PAGE_SIZE,
} from '../src/services/sso/kc-admin';

/**
 * The Admin API client of the group sync (ADR 0266, stage 2) against a scripted `fetch`: the token
 * (discovery, Basic, caching, one retry on 401), the group (exact name) and the member pages.
 *
 * The two things worth a test of their own are the ones that fail quietly. A token cached past its
 * life makes every pass fail with a 401 that looks like a revoked service client; a client that put a
 * response body into an error would write the personal data of the whole realm to the application
 * log. So the errors are asserted by what they do NOT contain.
 */

const ISSUER = 'https://sso.example.invalid/realms/test';
const ADMIN_API = 'https://sso.example.invalid/admin/realms/test';
const TOKEN_URL = `${ISSUER}/protocol/openid-connect/token`;
const SECRET = 'very-secret-value';

interface Call {
  url: string;
  method: string;
  headers: Headers;
  body?: unknown;
  signal?: AbortSignal | null;
  redirect?: RequestRedirect;
}

let calls: Call[];
let handler: (call: Call) => Response | Promise<Response>;
let clock: number;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function client() {
  return createKcAdminClient({
    issuer: ISSUER,
    adminApi: ADMIN_API,
    clientId: 'sync client',
    clientSecret: SECRET,
    now: () => clock,
  });
}

/** The usual healthy server: discovery, a token that lives `expiresIn` seconds, one group. */
function healthy(members: unknown[], opts: { expiresIn?: number } = {}) {
  let tokens = 0;
  handler = (call) => {
    if (call.url === `${ISSUER}/.well-known/openid-configuration`) {
      return json({ issuer: ISSUER, token_endpoint: TOKEN_URL });
    }
    if (call.url === TOKEN_URL) {
      tokens += 1;
      return json({ access_token: `token-${tokens}`, expires_in: opts.expiresIn ?? 300 });
    }
    const url = new URL(call.url);
    if (url.pathname.endsWith('/groups')) {
      return json([
        { id: 'g0', name: 'access-group-old' },
        { id: 'parent', name: 'parent', subGroups: [{ id: 'g1', name: 'access-group' }] },
      ]);
    }
    if (url.pathname.endsWith('/groups/g1/members')) {
      const first = Number(url.searchParams.get('first'));
      const max = Number(url.searchParams.get('max'));
      return json(members.slice(first, first + max));
    }
    return json({}, 404);
  };
}

beforeEach(() => {
  calls = [];
  clock = 1_000_000;
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: init?.body,
      signal: init?.signal,
      redirect: init?.redirect,
    };
    calls.push(call);
    return handler(call);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const tokenCalls = () => calls.filter((c) => c.url === TOKEN_URL);

describe('token', () => {
  it('is fetched by client_credentials with HTTP Basic, form-encoded, and never as a parameter', async () => {
    healthy([]);

    await client().groupMembers('access-group');

    const [call] = tokenCalls();
    expect(call!.method).toBe('POST');
    expect(call!.body).toBe('grant_type=client_credentials');
    expect(call!.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(call!.headers.get('authorization')).toBe(
      `Basic ${Buffer.from(`${encodeURIComponent('sync client')}:${SECRET}`).toString('base64')}`,
    );
  });

  it('is reused until 30 seconds before it expires, then fetched again', async () => {
    healthy([], { expiresIn: 300 });
    const kc = client();

    await kc.groupMembers('access-group');
    clock += 269_000;
    await kc.groupMembers('access-group');
    expect(tokenCalls()).toHaveLength(1);

    clock += 2_000;
    await kc.groupMembers('access-group');
    expect(tokenCalls()).toHaveLength(2);
    // The discovery document is read once for all three runs.
    expect(calls.filter((c) => c.url.endsWith('/.well-known/openid-configuration'))).toHaveLength(
      1,
    );
  });

  it('retries once with a fresh token on 401, and then gives up', async () => {
    healthy([]);
    const ok = handler;
    let refused = 1;
    handler = (call) => {
      if (call.url.includes('/groups') && refused > 0) {
        refused -= 1;
        return json({}, 401);
      }
      return ok(call);
    };

    await expect(client().groupMembers('access-group')).resolves.toEqual([]);
    expect(tokenCalls()).toHaveLength(2);

    handler = (call) => (call.url.includes('/groups') ? json({}, 401) : ok(call));
    await expect(client().groupMembers('access-group')).rejects.toMatchObject({
      step: 'group lookup',
      status: 401,
    });
  });

  it('refuses a discovery document of another issuer, and a token response without a token', async () => {
    handler = (call) =>
      call.url.endsWith('/.well-known/openid-configuration')
        ? json({ issuer: 'https://other.example.invalid', token_endpoint: TOKEN_URL })
        : json({});
    await expect(client().groupMembers('access-group')).rejects.toMatchObject({
      step: 'discovery',
      detail: 'issuer differs',
    });

    healthy([]);
    const ok = handler;
    handler = (call) => (call.url === TOKEN_URL ? json({ token_type: 'Bearer' }) : ok(call));
    await expect(client().groupMembers('access-group')).rejects.toMatchObject({
      step: 'service client token',
      detail: 'no access_token',
    });
  });
});

describe('group and members', () => {
  it('takes the group by its exact name, even one nested under another', async () => {
    healthy([{ id: 'a', enabled: true }]);

    const members = await client().groupMembers('access-group');

    expect(members.map((m) => m.id)).toEqual(['a']);
    const search = calls.find((c) => new URL(c.url).pathname.endsWith('/groups'))!;
    const query = new URL(search.url).searchParams;
    expect(query.get('search')).toBe('access-group');
    expect(query.get('exact')).toBe('true');
    expect(query.get('briefRepresentation')).toBe('true');
    expect(search.headers.get('authorization')).toBe('Bearer token-1');
  });

  it('a group that is not found is an error, not an empty group', async () => {
    healthy([]);

    await expect(client().groupMembers('nobody')).rejects.toMatchObject({
      step: 'group lookup',
      detail: 'group not found',
    });
  });

  it('pages by 100 until a short page; a full last page costs one more empty request', async () => {
    const make = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ id: `m${i}`, enabled: true }));
    healthy(make(230));
    expect(await client().groupMembers('access-group')).toHaveLength(230);
    const pages = calls
      .filter((c) => c.url.includes('/members'))
      .map((c) => Number(new URL(c.url).searchParams.get('first')));
    expect(pages).toEqual([0, 100, 200]);

    calls = [];
    healthy(make(KC_MEMBERS_PAGE_SIZE));
    expect(await client().groupMembers('access-group')).toHaveLength(100);
    expect(calls.filter((c) => c.url.includes('/members'))).toHaveLength(2);
  });

  // `emailVerified` comes with every member and is dropped like `attributes`: the auto-link does not
  // ask it (ADR 0266 decision 5 — su10 has no SMTP, so the flag is false for almost everyone).
  it('keeps only the six fields, and only a literal true counts as enabled', async () => {
    healthy([
      {
        id: 'a',
        username: 'u',
        email: 'a@example.test',
        firstName: 'F',
        lastName: 'L',
        enabled: true,
        emailVerified: true,
        attributes: { secret: ['x'] },
        credentials: [{ value: 'hash' }],
      },
      { id: 'b', enabled: 'true', emailVerified: 'true' },
      { id: 'c' },
      { notAnId: 1 },
    ]);

    const members = await client().groupMembers('access-group');

    const empty = { username: null, email: null, firstName: null, lastName: null };
    expect(members).toEqual([
      {
        id: 'a',
        username: 'u',
        email: 'a@example.test',
        firstName: 'F',
        lastName: 'L',
        enabled: true,
      },
      { id: 'b', ...empty, enabled: false },
      { id: 'c', ...empty, enabled: false },
    ]);
  });

  it('every request has a timeout and refuses to follow a redirect', async () => {
    healthy([]);

    await client().groupMembers('access-group');

    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.signal).toBeInstanceOf(AbortSignal);
      expect(call.redirect).toBe('error');
    }
  });
});

describe('errors', () => {
  it('say the step and the status and never a body, a token or the secret', async () => {
    healthy([]);
    const ok = handler;
    handler = (call) =>
      call.url.includes('/groups')
        ? json({ error: 'personal-data-of-a-person', user: 'a@example.test' }, 403)
        : ok(call);

    const error = await client()
      .groupMembers('access-group')
      .catch((e: unknown) => e as KcAdminError);

    expect(error).toBeInstanceOf(KcAdminError);
    expect(error.message).toBe('Keycloak Admin API: group lookup — HTTP 403');
    for (const leaked of ['personal-data', 'a@example.test', SECRET, 'token-1', 'Bearer']) {
      expect(error.message).not.toContain(leaked);
    }
  });

  it('a network failure is named by its class and code, not by its message or URL', async () => {
    healthy([]);
    handler = () => {
      throw Object.assign(new TypeError(`fetch failed for ${ADMIN_API}`), {
        cause: { code: 'ECONNREFUSED' },
      });
    };

    const error = await client()
      .groupMembers('access-group')
      .catch((e: unknown) => e as KcAdminError);

    expect(error.step).toBe('discovery');
    expect(error.message).toBe('Keycloak Admin API: discovery (TypeError, ECONNREFUSED)');
  });

  it('an answer that is not JSON is an error of its step', async () => {
    healthy([]);
    const ok = handler;
    handler = (call) =>
      call.url.includes('/members') ? new Response('<html>oops</html>', { status: 200 }) : ok(call);

    await expect(client().groupMembers('access-group')).rejects.toMatchObject({
      step: 'group members',
      detail: 'not JSON',
    });
  });
});
