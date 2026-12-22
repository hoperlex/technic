import { pino, type DestinationStream } from 'pino';
import { config } from './config';

/** Paths masked in logs (§20). */
export const redactPaths = [
  'req.headers.authorization',
  'req.headers.cookie',
  // The CSRF value is derived from a session id; not a credential by itself, but there is no reason
  // for it to sit in a log next to the session it belongs to.
  'req.headers["x-csrf-token"]',
  'res.headers["set-cookie"]',
  'password',
  'newPassword',
  'currentPassword',
  'passwordHash',
  'accessToken',
  'refreshToken',
  'token',
  'secretAccessKey',
  '*.password',
  '*.newPassword',
  '*.passwordHash',
  '*.accessToken',
  '*.refreshToken',
  // su10 sign-in (ADR 0266, stage 3; prompt §2.7). None of these is logged on purpose — the callback
  // reports a step and a status — but a future log line that carries a request body, a token
  // response or a decoded cookie must not leak the PKCE verifier or a token because somebody forgot.
  // Both spellings, as the protocol and our code write them.
  //
  // **Bare `code` and `state` are NOT on this list, and neither are `*.code` and `*.state`.** They
  // would mask `err.code` (`ECONNREFUSED`, a Postgres SQLSTATE, our own `AppError` codes) and every
  // other `code` field of every log line — the one field an operator reads first — to hide values
  // that are already out of the log's reach: the callback's query string is dropped by
  // `loggedUrl`, and the two are listed below only where they can be the authorization response.
  'session_state',
  'code_verifier',
  'codeVerifier',
  'idToken',
  'id_token',
  'access_token',
  'refresh_token',
  'client_secret',
  'clientSecret',
  '*.session_state',
  '*.code_verifier',
  '*.codeVerifier',
  '*.idToken',
  '*.id_token',
  '*.access_token',
  '*.refresh_token',
  '*.client_secret',
  '*.clientSecret',
  'req.headers["set-cookie"]',
  'req.query.code',
  'req.query.state',
  'req.query.session_state',
  'query.code',
  'query.state',
  'query.session_state',
];

/**
 * The URL of a request as it is logged. For `/api/auth/*` the query string is dropped: the
 * callback's query is `code`, `state` and `session_state` — the single-use authorization code and
 * the values that bind the browser to its sign-in — and a request line in a log is kept for months
 * and read by people who must not be able to replay either (prompt §2.7, «строку запроса не
 * писать»). Every other route keeps its query: it is how an operator reads a slow list.
 */
export function loggedUrl(url: string): string {
  const cut = url.indexOf('?');
  if (cut === -1) return url;
  const path = url.slice(0, cut);
  return path === '/api/auth' || path.startsWith('/api/auth/') ? path : url;
}

interface LoggedRequest {
  method?: string;
  url?: string;
  host?: string;
  hostname?: string;
  ip?: string;
  socket?: { remotePort?: number };
  raw?: { httpVersion?: string };
}

/**
 * Fastify logs `{ req }` and relies on the serializer of the logger for its shape. This one mirrors
 * Fastify's default (method, url, host, remote address and port) with the URL of {@link loggedUrl};
 * request headers are not part of it, as in the default.
 */
export const requestSerializer = (req: LoggedRequest) => ({
  method: req.method,
  url: req.url === undefined ? undefined : loggedUrl(req.url),
  host: req.host ?? req.hostname,
  remoteAddress: req.ip,
  remotePort: req.socket?.remotePort,
});

export function buildLogger(destination?: DestinationStream) {
  return pino(
    {
      level: config.logLevel,
      redact: { paths: redactPaths, censor: '[REDACTED]' },
      serializers: { req: requestSerializer },
      transport:
        config.isDev && !destination
          ? { target: 'pino-pretty', options: { colorize: true, translateTime: 'SYS:standard' } }
          : undefined,
    },
    destination,
  );
}

export const logger = buildLogger();
