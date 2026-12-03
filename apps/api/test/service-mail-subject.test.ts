import { describe, expect, it, vi } from 'vitest';
import {
  MODULE_MAIL_EVENTS,
  SERVICE_REQUEST_STATUSES,
  formatServiceRequestNumber,
  type ModuleMailEvent,
  type ServiceRequestStatus,
} from '@technic/contracts';
import {
  renderServiceLetter,
  type ServiceLetterData,
  type ServiceLetterExtra,
} from '../src/services/service-request-mail';
import { renderRequesterLetter } from '../src/services/service-request-requester-mail';
import type { ServiceMailAudience } from '../src/services/service-request-mail-audience';

/*
 * The subject of a letter about a request is the key an answer to it is matched by (ADR 0258): the
 * mail intake reads the request number out of the subject of the reply. The shape is pinned here
 * because nothing else holds it — a subject reworded "for readability" without the number would
 * not fail a single other test, and every reply to such a letter would silently stop matching.
 *
 * No database: the planners only decide who gets a letter, and the subject is a pure function of
 * the letter data.
 */

vi.mock('../src/config', () => ({
  config: {
    publicOrigin: 'https://portal.example.invalid',
    mail: { enabled: true, accounts: {} },
    serviceRequests: {},
  },
}));
vi.mock('../src/logger', () => ({ logger: {} }));
vi.mock('../src/db/client', () => ({ db: {} }));

const NUM = 4312;
const NUMBER = formatServiceRequestNumber(NUM);

/**
 * What the intake accepts at the start of a subject: the number in the portal's own form, behind
 * the urgency mark of the service letters. `Re:` and `Fwd:` prefixes are added by mail clients in
 * front of this and are the intake's business, not the letter's.
 */
const SUBJECT_SHAPE = /^(?:СРОЧНО · )?(СО-\d+) · \S/u;

function letterData(overrides: Partial<ServiceLetterData> = {}): ServiceLetterData {
  return {
    requestId: '00000000-0000-4000-8000-000000000001',
    num: NUM,
    status: 'in_work',
    isUrgent: false,
    urgencyReason: '',
    description: 'Не печатает',
    responsibleName: 'Иванов И. И.',
    responsiblePhone: '+7 900 000-00-00',
    officeEquipmentId: null,
    equipmentName: '',
    equipmentSerialNumber: '',
    equipmentInventoryNumber: '',
    equipmentLocation: '',
    objectCode: null,
    objectName: null,
    currentPlace: null,
    departmentName: 'Отдел снабжения',
    attachments: 0,
    authorName: 'Петров П. П.',
    executorNames: 'Сидоров С. С.',
    serviceName: null,
    estimatedTotalAmount: null,
    ...overrides,
  };
}

const EXTRA: ServiceLetterExtra = {
  fromStatus: 'new',
  comment: 'Причина',
  estimate: { revision: 1, action: 'submit' },
  document: { kind: 'act', names: ['akt.pdf'], total: 1 },
  message: { authorName: 'Оператор', addressees: 'Всем участникам', body: 'Текст' },
};

/** The events of a request's own letters: the candidate and requester events have other planners. */
const SERVICE_EVENTS = MODULE_MAIL_EVENTS.filter(
  (event): event is ModuleMailEvent =>
    event.startsWith('service_request_') && !event.startsWith('service_request_requester_'),
);

const SERVICE_AUDIENCES: ServiceMailAudience[] = [
  'internal',
  'contractor',
  'contractor_withdrawn',
  'copy',
];

describe('тема письма службе и подрядчику', () => {
  it('набор событий не пуст: тест не проходит вхолостую', () => {
    expect(SERVICE_EVENTS.length).toBeGreaterThanOrEqual(7);
  });

  it.each(SERVICE_EVENTS.flatMap((event) => SERVICE_AUDIENCES.map((a) => [event, a] as const)))(
    '%s, аудитория %s: «СО-<номер> · …» в начале',
    (event, audience) => {
      const { subject } = renderServiceLetter(event, letterData(), audience, EXTRA);
      const match = SUBJECT_SHAPE.exec(subject);
      expect(match, subject).not.toBeNull();
      expect(match![1]).toBe(NUMBER);
    },
  );

  it('срочная заявка: пометка стоит перед номером, а не вместо него', () => {
    const { subject } = renderServiceLetter(
      'service_request_status_changed',
      letterData({ isUrgent: true, urgencyReason: 'Сломан принтер бухгалтерии' }),
      'internal',
      EXTRA,
    );
    expect(subject.startsWith(`СРОЧНО · ${NUMBER} · `)).toBe(true);
    expect(SUBJECT_SHAPE.exec(subject)?.[1]).toBe(NUMBER);
  });
});

describe('тема письма заявителю', () => {
  const STATUS_LETTERS: ServiceRequestStatus[] = SERVICE_REQUEST_STATUSES.filter((status) =>
    ['in_work', 'on_hold', 'done', 'accepted', 'cancelled'].includes(status),
  );

  it('набор статусов не пуст: тест не проходит вхолостую', () => {
    expect(STATUS_LETTERS).toHaveLength(5);
  });

  it.each(STATUS_LETTERS)('письмо о статусе «%s»: «СО-<номер> · …»', (status) => {
    const { subject } = renderRequesterLetter(
      'service_request_requester_status',
      letterData({ status }),
      { toStatus: status, comment: 'Причина' },
    );
    expect(SUBJECT_SHAPE.exec(subject)?.[1]).toBe(NUMBER);
  });

  it('письмо о сообщении: «СО-<номер> · …»', () => {
    const { subject } = renderRequesterLetter('service_request_requester_comment', letterData(), {
      message: EXTRA.message,
    });
    expect(SUBJECT_SHAPE.exec(subject)?.[1]).toBe(NUMBER);
  });

  it('срочность заявки в теме письма заявителю не отмечается: пометка — слово службы', () => {
    const { subject } = renderRequesterLetter(
      'service_request_requester_comment',
      letterData({ isUrgent: true, urgencyReason: 'Срочно' }),
      { message: EXTRA.message },
    );
    expect(subject.startsWith(`${NUMBER} · `)).toBe(true);
  });
});
