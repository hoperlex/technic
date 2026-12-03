import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Every letter the portal sends says that it is machine-generated (ADR 0258).
 *
 * Replies to portal letters land in a mailbox that is read by people and, once the mail intake is
 * on, by a program. An out-of-office answer or a delivery receipt to a portal letter must not look
 * like a person's reply, and two automatic mailboxes must not answer each other forever. The place
 * where the headers can be lost silently is the one call into the SMTP library, so that call is
 * what is asserted — not delivery.
 */

const sendMail = vi.fn(async () => ({ messageId: 'test-message-id' }));

vi.mock('nodemailer', () => ({
  default: {
    createTransport: () => ({ sendMail, close: () => {} }),
  },
}));

const { AUTO_GENERATED_HEADERS, createMailTransport } = await import('../src/mail-transport');

const CFG = {
  transport: 'smtp' as const,
  host: 'smtp.example.invalid',
  port: 587,
  secure: false,
  user: 'user',
  password: 'password',
  from: 'Ремонт <repair@example.invalid>',
  replyTo: '',
};

const MAIL = {
  to: 'someone@example.invalid',
  subject: 'СО-14 · Заявка принята в работу',
  text: 'тело',
  html: '<p>тело</p>',
};

describe('заголовки автоматического письма', () => {
  beforeEach(() => sendMail.mockClear());

  /**
   * `All` would also swallow Exchange's delivery and non-delivery reports: a bounce for a wrong
   * address must still come back, so the value names the answers to suppress instead.
   */
  it('X-Auto-Response-Suppress не подавляет отчёты о доставке и недоставке', async () => {
    const transport = createMailTransport(CFG, () => {});
    await transport.send(MAIL);

    const headers = (sendMail.mock.calls[0]![0] as { headers: Record<string, string> }).headers;
    expect(headers['X-Auto-Response-Suppress']).not.toMatch(/\b(All|DR|NDR|RN|NRN)\b/);
    expect(headers['X-Auto-Response-Suppress']).toBe('OOF, AutoReply');
  });

  /** nodemailer may write into the object it is given; the shared constant must survive a send. */
  it('нодмейлеру отдаётся копия заголовков, общая константа не меняется', async () => {
    sendMail.mockImplementationOnce(async (data: { headers: Record<string, string> }) => {
      data.headers['X-Mutated'] = '1';
      return { messageId: 'test-message-id' };
    });
    const transport = createMailTransport(CFG, () => {});
    await transport.send(MAIL);

    expect(AUTO_GENERATED_HEADERS).toEqual({
      'Auto-Submitted': 'auto-generated',
      'X-Auto-Response-Suppress': 'OOF, AutoReply',
    });
    expect(sendMail.mock.calls[0]![0]).toMatchObject({ headers: { 'X-Mutated': '1' } });
  });

  it('каждое письмо несёт Auto-Submitted и X-Auto-Response-Suppress', async () => {
    const transport = createMailTransport(CFG, () => {});
    await transport.send(MAIL);

    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(sendMail.mock.calls[0]![0]).toMatchObject({
      headers: { 'Auto-Submitted': 'auto-generated', 'X-Auto-Response-Suppress': 'OOF, AutoReply' },
    });
  });

  it('заголовки не зависят от обратного адреса и от наличия html-части', async () => {
    const transport = createMailTransport({ ...CFG, replyTo: 'portal@example.invalid' }, () => {});
    await transport.send({ ...MAIL, html: '', replyTo: 'repair@example.invalid' });

    expect(sendMail.mock.calls[0]![0]).toMatchObject({
      replyTo: 'repair@example.invalid',
      headers: { 'Auto-Submitted': 'auto-generated', 'X-Auto-Response-Suppress': 'OOF, AutoReply' },
    });
  });
});
