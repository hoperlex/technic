/**
 * Read-only client of the Keycloak Admin API for the group sync (ADR 0266, stage 2).
 *
 * **Who calls.** The service client `KC_ADMIN_CLIENT_ID` (client_credentials). Its service account
 * holds `view-users` only, so it can read groups and their members and change nothing. The portal's
 * own sign-in client (stage 3) is another client with another secret and is not used here.
 *
 * **Where the token endpoint comes from.** The discovery document of `OIDC_ISSUER`
 * (`/.well-known/openid-configuration`), read once and kept for an hour: the standard asks the
 * portal to find the endpoint, not to guess `…/protocol/openid-connect/token`. A discovery whose
 * `issuer` differs from the configured one is refused — the secret is about to be sent to whatever
 * address that document names.
 *
 * **What never reaches a log or an error text.** Tokens, the secret and every response body: an
 * error carries the step and the HTTP status (or the error class of a network failure) and nothing
 * the server said. The Admin API answers with personal data of every account it lists.
 *
 * **Plain `fetch`, looked up at call time.** The sync tests stub the global; a reference captured
 * at import would keep calling the real one.
 */

/** One member of the access group, cut down to what the sync uses. `id` is the `sub` of the tokens. */
export interface KcMember {
  id: string;
  username: string | null;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  enabled: boolean;
  /**
   * su10's word that the address belongs to the person. Only a literal `true` counts, like
   * `enabled`: the auto-link by address trusts nothing less (`findAutoLinkTarget`).
   */
  emailVerified: boolean;
}

/**
 * The Admin API did not give an answer that can be trusted. `step` and `status` are the whole text
 * on purpose — see the file comment. A partial read must change nothing, and callers rely on this
 * error to know the read was not complete.
 */
export class KcAdminError extends Error {
  constructor(
    readonly step: string,
    readonly status: number | null,
    readonly detail?: string,
  ) {
    super(
      `Keycloak Admin API: ${step}${status === null ? '' : ` — HTTP ${status}`}${detail ? ` (${detail})` : ''}`,
    );
    this.name = 'KcAdminError';
  }
}

export interface KcAdminClient {
  /**
   * All members of the group with exactly this name, read page by page. A group that is not there
   * is an error, not an empty list: an empty answer would read as «everybody left».
   */
  groupMembers(name: string): Promise<KcMember[]>;
}

export interface KcAdminOptions {
  /** `OIDC_ISSUER`: where the discovery document lives. */
  issuer: string;
  /** `KC_ADMIN_API`: the Admin API base of the realm, `https://host/admin/realms/<realm>`. */
  adminApi: string;
  clientId: string;
  clientSecret: string;
  now?: () => number;
}

/** Page size of the member list; a page shorter than this is the last one. */
export const KC_MEMBERS_PAGE_SIZE = 100;
/** Hard stop against a server that never returns a short page: 50 000 members is far beyond any group. */
const MAX_PAGES = 500;
const HTTP_TIMEOUT_MS = 10_000;
/** A token counts as expired this long before it does, so a request begun at the edge never meets a 401. */
const TOKEN_MARGIN_MS = 30_000;
/** Lifetime assumed when the server sends no `expires_in`: short, so an unknown token is not kept long. */
const TOKEN_FALLBACK_MS = 60_000;
const DISCOVERY_TTL_MS = 60 * 60 * 1000;

/** What a network failure may say about itself: its class and code, never its message (it may carry a URL). */
function describeNetworkError(e: unknown): string {
  const name = e instanceof Error ? e.name : 'error';
  const code = (e as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof code === 'string' ? `${name}, ${code}` : name;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** The group with the exact name among the found ones and their subgroups: the search also returns partial matches. */
function findGroupId(groups: unknown, name: string): string | null {
  if (!Array.isArray(groups)) return null;
  for (const raw of groups as Array<{ id?: unknown; name?: unknown; subGroups?: unknown } | null>) {
    if (raw && raw.name === name && typeof raw.id === 'string') return raw.id;
    const nested = findGroupId(raw?.subGroups, name);
    if (nested) return nested;
  }
  return null;
}

function toMember(raw: unknown): KcMember | null {
  const r = raw as Record<string, unknown> | null;
  if (!r || typeof r.id !== 'string') return null;
  return {
    id: r.id,
    username: text(r.username),
    email: text(r.email),
    firstName: text(r.firstName),
    lastName: text(r.lastName),
    // Only a literal `true` counts (plan A10): a missing flag must not turn a person into a member.
    enabled: r.enabled === true,
    emailVerified: r.emailVerified === true,
  };
}

export function createKcAdminClient(options: KcAdminOptions): KcAdminClient {
  const now = options.now ?? Date.now;
  const adminBase = options.adminApi.replace(/\/+$/, '');
  const discoveryUrl = `${options.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
  let tokenEndpoint: { url: string; expiresAt: number } | null = null;
  let cachedToken: { value: string; expiresAt: number } | null = null;

  async function send(url: string, init: RequestInit, step: string): Promise<Response> {
    try {
      // `redirect: 'error'`: these requests carry the service client's secret or a bearer token, and
      // an answer that sends them somewhere else is a misconfigured realm, not something to follow.
      return await globalThis.fetch(url, {
        ...init,
        redirect: 'error',
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
    } catch (e) {
      throw new KcAdminError(step, null, describeNetworkError(e));
    }
  }

  async function discoverTokenEndpoint(): Promise<string> {
    if (tokenEndpoint && tokenEndpoint.expiresAt > now()) return tokenEndpoint.url;
    tokenEndpoint = null;
    const step = 'discovery';
    const res = await send(discoveryUrl, { headers: { accept: 'application/json' } }, step);
    if (!res.ok) throw new KcAdminError(step, res.status);
    let doc: { issuer?: unknown; token_endpoint?: unknown };
    try {
      doc = (await res.json()) as typeof doc;
    } catch {
      throw new KcAdminError(step, res.status, 'not JSON');
    }
    if (doc.issuer !== options.issuer) throw new KcAdminError(step, res.status, 'issuer differs');
    const url = text(doc.token_endpoint);
    if (!url) throw new KcAdminError(step, res.status, 'no token_endpoint');
    try {
      new URL(url);
    } catch {
      throw new KcAdminError(step, res.status, 'token_endpoint is not a URL');
    }
    tokenEndpoint = { url, expiresAt: now() + DISCOVERY_TTL_MS };
    return url;
  }

  async function token(fresh: boolean): Promise<string> {
    if (!fresh && cachedToken && cachedToken.expiresAt > now()) return cachedToken.value;
    cachedToken = null;
    const step = 'service client token';
    const endpoint = await discoverTokenEndpoint();
    // RFC 6749 §2.3.1: the id and the secret are form-encoded before they go into the Basic header.
    const basic = Buffer.from(
      `${encodeURIComponent(options.clientId)}:${encodeURIComponent(options.clientSecret)}`,
    ).toString('base64');
    const res = await send(
      endpoint,
      {
        method: 'POST',
        headers: {
          authorization: `Basic ${basic}`,
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: 'grant_type=client_credentials',
      },
      step,
    );
    if (!res.ok) {
      // A refused token request may mean the discovery is stale (the realm moved): look it up again.
      tokenEndpoint = null;
      throw new KcAdminError(step, res.status);
    }
    let body: { access_token?: unknown; expires_in?: unknown };
    try {
      body = (await res.json()) as typeof body;
    } catch {
      throw new KcAdminError(step, res.status, 'not JSON');
    }
    const value = text(body.access_token);
    if (!value) throw new KcAdminError(step, res.status, 'no access_token');
    const lifetimeMs =
      typeof body.expires_in === 'number' && body.expires_in > 0
        ? body.expires_in * 1000
        : TOKEN_FALLBACK_MS;
    cachedToken = { value, expiresAt: now() + Math.max(0, lifetimeMs - TOKEN_MARGIN_MS) };
    return value;
  }

  async function authorizedGet(path: string, step: string): Promise<Response> {
    const request = async (bearer: string) =>
      send(
        `${adminBase}${path}`,
        { headers: { authorization: `Bearer ${bearer}`, accept: 'application/json' } },
        step,
      );
    let res = await request(await token(false));
    // The token may have been revoked before its time: one retry with a fresh one, then the answer stands.
    if (res.status === 401) res = await request(await token(true));
    return res;
  }

  async function getJson(path: string, step: string): Promise<unknown> {
    const res = await authorizedGet(path, step);
    if (!res.ok) throw new KcAdminError(step, res.status);
    try {
      return await res.json();
    } catch {
      throw new KcAdminError(step, res.status, 'not JSON');
    }
  }

  return {
    async groupMembers(name) {
      const groups = await getJson(
        `/groups?search=${encodeURIComponent(name)}&exact=true&briefRepresentation=true`,
        'group lookup',
      );
      const groupId = findGroupId(groups, name);
      if (!groupId) throw new KcAdminError('group lookup', null, 'group not found');

      const members: KcMember[] = [];
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const batch = await getJson(
          `/groups/${encodeURIComponent(groupId)}/members?briefRepresentation=true&first=${page * KC_MEMBERS_PAGE_SIZE}&max=${KC_MEMBERS_PAGE_SIZE}`,
          'group members',
        );
        if (!Array.isArray(batch)) throw new KcAdminError('group members', null, 'not a list');
        for (const raw of batch) {
          const member = toMember(raw);
          if (member) members.push(member);
        }
        if (batch.length < KC_MEMBERS_PAGE_SIZE) return members;
      }
      throw new KcAdminError('group members', null, 'too many pages');
    },
  };
}
