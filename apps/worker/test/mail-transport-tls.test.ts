import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Transport security of an SMTP channel. The option that matters is one argument of the SMTP
 * library call, and losing it changes nothing a test of delivery would see: letters keep going,
 * only in clear text when the server stops offering STARTTLS. So the call itself is asserted.
 */

const createTransport = vi.fn((_options: Record<string, unknown>) => ({
  sendMail: async () => ({ messageId: 'id' }),
  close: () => {},
}));

vi.mock('nodemailer', () => ({ default: { createTransport } }));

const { createMailTransport } = await import('../src/mail-transport');

const CFG = {
  transport: 'smtp' as const,
  host: 'smtp.example.invalid',
  port: 587,
  secure: false,
  user: 'user',
  password: 'password',
  from: 'Портал <portal@example.invalid>',
  replyTo: '',
};

describe('SMTP channel transport security', () => {
  beforeEach(() => createTransport.mockClear());

  it('a channel without implicit TLS requires STARTTLS instead of falling back to clear text', () => {
    createMailTransport(CFG, () => {});

    expect(createTransport).toHaveBeenCalledTimes(1);
    expect(createTransport.mock.calls[0]![0]).toMatchObject({ secure: false, requireTLS: true });
  });

  it('an implicit TLS channel (465) is encrypted from the first byte and needs no upgrade', () => {
    createMailTransport({ ...CFG, port: 465, secure: true }, () => {});

    expect(createTransport.mock.calls[0]![0]).toMatchObject({ secure: true, requireTLS: false });
  });
});
