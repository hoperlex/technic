import { describe, expect, it } from 'vitest';
import {
  SERVICE_REPLY_MAIL_REASONS,
  SERVICE_REPLY_MAIL_STATUSES,
  OFFICE_EQUIPMENT_OPERATOR_GRANT,
  canHandleUnmatchedServiceMail,
  canServiceMailboxWriteChat,
  isAssignedServiceMailbox,
  serviceReplyMailPairs,
  serviceReplyMailReasonLabels,
  serviceRequestNumbersInSubject,
  formatServiceRequestNumber,
} from '@technic/contracts';

/**
 * The rules of the reply intake that live in the contracts (ADR 0258): the request number in a
 * subject, the sender that is a company's mailbox, and the closed vocabulary of outcomes.
 */

describe('serviceRequestNumbersInSubject', () => {
  it.each([
    ['СО-12 · Заявка принята', [12]],
    ['Re: СО-12 · Заявка принята', [12]],
    ['RE: Fwd: СО-12', [12]],
    ['СРОЧНО · СО-7 · Назначена', [7]],
    ['Re: СРОЧНО · со-7', [7]],
    ['CO-31 · Нужен выезд', [31]],
    ['co-31', [31]],
    // Cyrillic С with Latin O, the layout switched in the middle of a word.
    ['СO-44 вопрос', [44]],
    ['Re: СО‑45 · Заявка', [45]],
    ['Re: СО–46', [46]],
    ['СО-12 — по заявке идёт работа', [12]],
    ['(СО-9)', [9]],
    ['№СО-9', [9]],
    ['СО-5 и снова СО-5', [5]],
  ])('finds the number in «%s»', (subject, expected) => {
    expect(serviceRequestNumbersInSubject(subject)).toEqual(expected);
  });

  it('finds two numbers when the subject names two requests', () => {
    expect(serviceRequestNumbersInSubject('СО-12 и СО-13')).toEqual([12, 13]);
  });

  it.each([
    'Без номера',
    'ПСО-12 это другое слово',
    'со 5 апреля приезжайте',
    'СО12 без дефиса',
    'СО-',
    'ТС-12 · заказ транспорта',
    'СО-1234567890 слишком длинный',
    'Заявка №12',
  ])('finds nothing in «%s»', (subject) => {
    expect(serviceRequestNumbersInSubject(subject)).toEqual([]);
  });

  it('finds every number the portal itself writes into a subject', () => {
    for (const num of [1, 99, 123456]) {
      const number = formatServiceRequestNumber(num);
      expect(serviceRequestNumbersInSubject(`${number} · Заявка принята`)).toEqual([num]);
      expect(serviceRequestNumbersInSubject(`СРОЧНО · ${number} · Назначена`)).toEqual([num]);
      expect(serviceRequestNumbersInSubject(`${number} — по заявке идёт работа`)).toEqual([num]);
    }
  });
});

describe('the sender that is a company mailbox', () => {
  const mailbox = 'Service@Contractor.RU';

  it('matches the assigned company’s mailbox in any case and with spaces', () => {
    expect(
      isAssignedServiceMailbox({
        senderAddress: 'service@contractor.ru',
        assignedMailbox: mailbox,
      }),
    ).toBe(true);
    expect(
      isAssignedServiceMailbox({
        senderAddress: ' SERVICE@contractor.ru ',
        assignedMailbox: mailbox,
      }),
    ).toBe(true);
  });

  it('matches nobody when the company has no mailbox, and not an empty sender either', () => {
    expect(
      isAssignedServiceMailbox({ senderAddress: 'service@contractor.ru', assignedMailbox: '' }),
    ).toBe(false);
    expect(isAssignedServiceMailbox({ senderAddress: '', assignedMailbox: '' })).toBe(false);
    expect(isAssignedServiceMailbox({ senderAddress: '', assignedMailbox: mailbox })).toBe(false);
  });

  it('does not match another address, even a similar one', () => {
    expect(
      isAssignedServiceMailbox({ senderAddress: 'other@contractor.ru', assignedMailbox: mailbox }),
    ).toBe(false);
    expect(
      isAssignedServiceMailbox({
        senderAddress: 'service@contractor.ru.evil',
        assignedMailbox: mailbox,
      }),
    ).toBe(false);
  });

  it('may write while the request is open and not when it is closed', () => {
    const facts = { senderAddress: 'service@contractor.ru', assignedMailbox: mailbox };
    for (const status of ['new', 'in_work', 'on_hold', 'done'] as const) {
      expect(canServiceMailboxWriteChat(facts, status), status).toBe(true);
    }
    for (const status of ['accepted', 'cancelled'] as const) {
      expect(canServiceMailboxWriteChat(facts, status), status).toBe(false);
    }
    expect(canServiceMailboxWriteChat({ ...facts, senderAddress: 'x@y.ru' }, 'new')).toBe(false);
  });
});

describe('the vocabulary of outcomes', () => {
  it('has a reason list per status, no reason twice, and a label for every reason', () => {
    const all = SERVICE_REPLY_MAIL_STATUSES.flatMap((s) => SERVICE_REPLY_MAIL_REASONS[s]);
    expect(new Set(all).size).toBe(all.length);
    for (const reason of all) {
      expect(serviceReplyMailReasonLabels[reason], reason).toMatch(/\S/u);
    }
    expect(Object.keys(serviceReplyMailReasonLabels).sort()).toEqual([...all].sort());
    expect(serviceReplyMailPairs()).toHaveLength(all.length);
  });
});

describe('who handles the list of unmatched letters', () => {
  it('is the administrator and the holder of «Ведение», and nobody else', () => {
    expect(canHandleUnmatchedServiceMail({ role: 'admin' })).toBe(true);
    expect(
      canHandleUnmatchedServiceMail({
        role: 'shtab',
        grantCodes: [OFFICE_EQUIPMENT_OPERATOR_GRANT],
      }),
    ).toBe(true);
    // A requester, a reader with no set, and nobody signed in.
    expect(canHandleUnmatchedServiceMail({ role: 'shtab' })).toBe(false);
    expect(canHandleUnmatchedServiceMail({ role: 'shtab', grantCodes: ['some_other_set'] })).toBe(
      false,
    );
    expect(canHandleUnmatchedServiceMail({ role: null })).toBe(false);
    expect(canHandleUnmatchedServiceMail(null)).toBe(false);
    expect(canHandleUnmatchedServiceMail(undefined)).toBe(false);
  });

  it('never opens for a contractor, even when «Ведение» is handed to him by hand', () => {
    expect(
      canHandleUnmatchedServiceMail({
        role: 'operator',
        counterpartyType: 'service',
        grantCodes: [OFFICE_EQUIPMENT_OPERATOR_GRANT],
      }),
    ).toBe(false);
  });
});
