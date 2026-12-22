/**
 * The path of a request as the ROUTER reads it: query cut off and percent-escapes decoded.
 *
 * **Why this exists.** find-my-way (Fastify's router) decodes the path before it matches a route, so
 * `/%6Detrics` is `/metrics` to it. A guard that decides by the raw `req.url` — the wall around the
 * service routes, the maintenance gate, the client-contract gate — would match `/metrics`, `/health`
 * and `/api/v1` against the text the client wrote and let the encoded spelling of the same path
 * through: the route answers, the guard never saw it. Deciding on the same path the router decided on
 * closes that.
 *
 * `decodeURI`, not `decodeURIComponent`, because that is what the router uses: escapes of reserved
 * characters (`%2F`, `%3F`…) stay escaped, so a guard never sees a slash the router does not.
 * A malformed escape is kept as written: the router refuses such a URL itself, and a guard that
 * matches the raw text only ever errs towards «gated».
 */
export function routedPath(url: string): string {
  const cut = url.indexOf('?');
  const raw = cut === -1 ? url : url.slice(0, cut);
  try {
    return decodeURI(raw);
  } catch {
    return raw;
  }
}
