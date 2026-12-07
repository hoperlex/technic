import { pino } from 'pino';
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
];

export const logger = pino({
  level: config.logLevel,
  redact: { paths: redactPaths, censor: '[REDACTED]' },
  transport: config.isDev
    ? { target: 'pino-pretty', options: { colorize: true, translateTime: 'SYS:standard' } }
    : undefined,
});
