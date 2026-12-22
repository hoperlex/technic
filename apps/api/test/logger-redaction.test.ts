import { describe, expect, it, vi } from 'vitest';
import { pino } from 'pino';

/**
 * The logger masks the credentials that ride request headers (ADR 0261 adds `X-CSRF-Token`).
 * The list is checked through a real pino instance, not by reading the array: a path with a typo
 * is in the list and masks nothing.
 */

vi.mock('../src/config', () => ({ config: { logLevel: 'silent', isDev: false } }));

const { redactPaths } = await import('../src/logger');

function logHeaders(headers: Record<string, string>): string {
  const lines: string[] = [];
  const log = pino(
    { redact: { paths: redactPaths, censor: '[REDACTED]' } },
    { write: (line: string) => lines.push(line) },
  );
  log.info({ req: { headers } }, 'request');
  return lines.join('');
}

describe('logger redaction of request headers', () => {
  it.each(['authorization', 'cookie', 'x-csrf-token'])('masks %s', (name) => {
    const out = logHeaders({ [name]: 'very-secret-value', 'user-agent': 'visible-agent' });
    expect(out).not.toContain('very-secret-value');
    expect(out).toContain('[REDACTED]');
    // Only the credential is masked: the rest of the line is what makes a log useful.
    expect(out).toContain('visible-agent');
  });
});

describe('logger redaction of the su10 sign-in values', () => {
  function logObject(fields: Record<string, unknown>): Record<string, unknown> {
    const lines: string[] = [];
    const log = pino(
      { redact: { paths: redactPaths, censor: '[REDACTED]' } },
      { write: (line: string) => lines.push(line) },
    );
    log.info(fields, 'line');
    return JSON.parse(lines.join('')) as Record<string, unknown>;
  }

  it('masks the verifier, the tokens, the secret and the authorization response query', () => {
    const out = JSON.stringify(
      logObject({
        code_verifier: 'verifier-secret',
        tokens: { access_token: 'at-secret', id_token: 'it-secret', refresh_token: 'rt-secret' },
        form: { client_secret: 'cs-secret', session_state: 'ss-secret' },
        req: { query: { code: 'code-secret', state: 'state-secret', session_state: 'ss2-secret' } },
        query: { code: 'code2-secret', state: 'state2-secret' },
      }),
    );

    for (const secret of [
      'verifier-secret',
      'at-secret',
      'it-secret',
      'rt-secret',
      'cs-secret',
      'ss-secret',
      'code-secret',
      'state-secret',
      'ss2-secret',
      'code2-secret',
      'state2-secret',
    ]) {
      expect(out, secret).not.toContain(secret);
    }
  });

  it('keeps `code` and `state` of an error and of every other field: the operator reads them first', () => {
    const out = logObject({
      err: { type: 'Error', message: 'connect failed', code: 'ECONNREFUSED', state: 'closed' },
      reply: { code: 'invalid_credentials' },
      sqlState: '23505',
    });

    expect(out.err).toMatchObject({ code: 'ECONNREFUSED', state: 'closed' });
    expect(out.reply).toEqual({ code: 'invalid_credentials' });
    expect(out.sqlState).toBe('23505');
  });
});
