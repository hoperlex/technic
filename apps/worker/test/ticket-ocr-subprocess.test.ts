import { afterEach, describe, expect, it } from 'vitest';
import { runLimited } from '../src/ticket-ocr/subprocess';

/**
 * The parsers run under `runLimited` read files strangers uploaded, while the worker's environment
 * holds the database URL, storage keys and mailbox passwords. The child must start with only what
 * a program needs. The check runs a real child (`env`) through the same shell wrapper, because the
 * wrapper is exactly where an inherited environment would slip back in.
 */

const MARKER = 'TECHNIC_TEST_SECRET_MARKER';

afterEach(() => {
  delete process.env[MARKER];
});

describe('runLimited child environment', () => {
  it('passes PATH and drops everything outside the allowlist', async () => {
    process.env[MARKER] = 'must-not-leak';

    const res = await runLimited('env', [], { timeoutMs: 10_000, memoryMb: 512 });

    expect(res.code).toBe(0);
    expect(res.stdout).toMatch(/^PATH=/mu);
    expect(res.stdout).not.toContain(MARKER);
    expect(res.stdout).not.toContain('must-not-leak');
    // Not one of the worker's variables, whatever the test runner happens to export.
    const names = res.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => line.slice(0, line.indexOf('=')));
    for (const name of names) {
      expect(['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'TZ', 'PWD', 'SHLVL', '_']).toContain(
        name,
      );
    }
  });
});
