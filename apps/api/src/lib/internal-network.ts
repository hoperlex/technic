import { isIP } from 'node:net';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { AppError } from './errors';
import { routedPath } from './request-path';

/**
 * The outer wall of the routes that are not for browsers (ADR 0266, plan A4): `/metrics`,
 * `/health/*` and `/internal/*` answer only the internal network and loopback.
 *
 * **Why the API has to do it itself now.** Until stage 3 the API sat on the `internal` network
 * alone, so «who can reach it» was «the web container and the worker». The su10 sign-in needs the
 * API to call Keycloak at its public address, which from this host only works through the shared
 * `edge` network (hairpin through the front nginx), so the API joins `edge` — and every other
 * container of the shared host can then reach `technic-api:3000` directly. The nginx of the web
 * container already refuses `/internal/` and never proxies `/metrics` or `/health`, but that wall
 * is no longer the only way in; this is the second.
 *
 * **The peer is the TCP peer, not `req.ip`.** `req.ip` follows `X-Forwarded-For` through the trusted
 * proxies; a direct caller on `edge` can write any header it likes. The socket's remote address
 * cannot be written by the caller.
 *
 * The allowed networks are the ones `TRUST_PROXY` names (the pinned subnet of the `internal`
 * network in `deploy/docker-compose.yml`): one setting says which peers are the portal's own
 * containers, for the client address and for this wall alike. Loopback is always allowed — the
 * container healthchecks run there. When `TRUST_PROXY` is a hop count or a boolean (development,
 * the stand, tests) there is no subnet to name and the wall is off, as before.
 */

export interface Cidr {
  version: 4 | 6;
  bytes: Uint8Array;
  bits: number;
}

function toBytes(address: string): { version: 4 | 6; bytes: Uint8Array } | null {
  // `::ffff:10.0.0.5` is an IPv4 peer seen through a dual-stack socket.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  const plain = mapped ? mapped[1]! : address;
  const version = isIP(plain);
  if (version === 4) {
    return { version: 4, bytes: Uint8Array.from(plain.split('.').map(Number)) };
  }
  if (version === 6) {
    // Expand `::` and parse the groups; no zone ids (`%eth0`) reach a server socket's peer.
    const [head = '', tail = ''] = plain.split('::');
    const left = head ? head.split(':') : [];
    const right = plain.includes('::') && tail ? tail.split(':') : [];
    const fill = plain.includes('::') ? 8 - left.length - right.length : 0;
    const groups = [...left, ...Array<string>(Math.max(fill, 0)).fill('0'), ...right];
    if (groups.length !== 8) return null;
    const bytes = new Uint8Array(16);
    groups.forEach((group, i) => {
      const value = parseInt(group || '0', 16);
      bytes[i * 2] = value >> 8;
      bytes[i * 2 + 1] = value & 0xff;
    });
    return { version: 6, bytes };
  }
  return null;
}

/** `10.77.0.0/24`, or a single address (a /32 or /128). `null` for anything else. */
export function parseCidr(text: string): Cidr | null {
  const [address, length, ...extra] = text.trim().split('/');
  if (!address || extra.length > 0) return null;
  const parsed = toBytes(address);
  if (!parsed) return null;
  const max = parsed.version === 4 ? 32 : 128;
  const bits = length === undefined ? max : Number(length);
  if (!Number.isInteger(bits) || bits < 0 || bits > max) return null;
  return { ...parsed, bits };
}

function inside(peer: { version: 4 | 6; bytes: Uint8Array }, net: Cidr): boolean {
  if (peer.version !== net.version) return false;
  let remaining = net.bits;
  for (let i = 0; remaining > 0; i += 1) {
    const take = Math.min(8, remaining);
    const mask = (0xff << (8 - take)) & 0xff;
    if ((peer.bytes[i]! & mask) !== (net.bytes[i]! & mask)) return false;
    remaining -= take;
  }
  return true;
}

const LOOPBACK: Cidr[] = [parseCidr('127.0.0.0/8')!, parseCidr('::1')!];

/** Whether the TCP peer is loopback or inside one of the networks. */
export function isInternalPeer(
  peerAddress: string | undefined,
  networks: readonly Cidr[],
): boolean {
  if (!peerAddress) return false;
  const peer = toBytes(peerAddress);
  if (!peer) return false;
  return [...LOOPBACK, ...networks].some((net) => inside(peer, net));
}

/**
 * The networks a `TRUST_PROXY` value names, or `null` when it names none (a hop count or a
 * boolean). Entries that are not addresses or CIDRs (proxy-addr's keywords such as `loopback`) are
 * skipped; if nothing is left the wall is off, which is what the value meant before this change.
 */
export function internalNetworksOf(
  trustProxy: boolean | number | string | string[],
): Cidr[] | null {
  if (typeof trustProxy === 'boolean' || typeof trustProxy === 'number') return null;
  const entries = Array.isArray(trustProxy) ? trustProxy : [trustProxy];
  const networks = entries.map(parseCidr).filter((net): net is Cidr => net !== null);
  return networks.length > 0 ? networks : null;
}

/**
 * Paths behind the wall. `/internal/*` has its own bearer secret too; this is the outer layer.
 *
 * Judged on the path the ROUTER reads (`routedPath`): `/%6Detrics` is `/metrics` to find-my-way, and a
 * wall that matched the raw text would let it through to the handler.
 */
export function isInternalOnlyPath(url: string): boolean {
  const path = routedPath(url);
  return (
    path === '/metrics' ||
    path === '/health' ||
    path.startsWith('/health/') ||
    path === '/internal' ||
    path.startsWith('/internal/')
  );
}

export function internalOnlyHook(networks: readonly Cidr[]) {
  return async (req: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    // Two views of the same request, either of which closes it: the decoded path, and the route the
    // router actually matched (a spelling neither of us anticipated still lands on a registered
    // `/metrics`, and the registered pattern is what the handler is).
    if (!isInternalOnlyPath(req.url) && !isInternalOnlyPath(req.routeOptions?.url ?? '')) return;
    if (isInternalPeer(req.raw.socket.remoteAddress, networks)) return;
    // The peer's address is not logged: it is a container of the shared host, not a person, but the
    // line is for the operator who must learn that something probes, and its path says so.
    req.log.warn(
      { path: routedPath(req.url) },
      'Служебный маршрут закрыт для адреса вне внутренней сети',
    );
    throw new AppError(403, 'forbidden', 'Доступ закрыт');
  };
}
