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
