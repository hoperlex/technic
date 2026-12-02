import { describe, expect, it, vi } from 'vitest';
import {
  chatLetterFileLines,
  renderServiceLetter,
  type ServiceLetterData,
  type ServiceLetterExtra,
  type ServiceLetterMessage,
} from '../src/services/service-request-mail';
import { renderRequesterLetter } from '../src/services/service-request-requester-mail';

// The letter builders import the config, the logger and the pool at module load; none of them is
// used by a pure body builder, so the test replaces them instead of setting a whole environment.
vi.mock('../src/config', () => ({
  config: { publicOrigin: 'https://portal.example.invalid', serviceRequests: {} },
}));
vi.mock('../src/logger', () => ({ logger: {} }));
vi.mock('../src/db/client', () => ({ db: {} }));

/**
 * The file lines of a chat letter (ADR 0254, «Files in letters»): names and a count, never a file,
 * and for each recipient only what the same rule lets him open in the feed — the rule is
 * `splitChatAttachments`, so the letter cannot name a file the download refuses.
 *
 * Pure: the letter is built from data and an extra, no database. The db file of the same area
 * (`service-request-chat-files.db.test.ts`) proves the rule behind the download itself.
 */

const BOTH: ServiceLetterMessage = {
  authorName: 'Иванов И. И.',
  addressees: 'Всем участникам',
  body: 'Смотрите вложения',
  files: [
    { name: 'foto.jpg', audience: 'all' },
    { name: 'schet-4412.pdf', audience: 'service' },
  ],
};

describe('chatLetterFileLines', () => {
  it('names every file for the readers of the finance audience', () => {
    expect(chatLetterFileLines(BOTH, 'internal')).toEqual([
      'Вложения: foto.jpg, schet-4412.pdf (см. в портале)',
    ]);
  });

  it('sends the contractor to a reply instead of the portal he has no account in', () => {
    expect(chatLetterFileLines(BOTH, 'contractor')).toEqual([
      'Вложения: foto.jpg, schet-4412.pdf (запросите их ответом на письмо)',
    ]);
  });

  it('shows the requester only what the feed shows him and counts the rest', () => {
    const lines = chatLetterFileLines(BOTH, 'requester');
    expect(lines).toEqual(['Вложения: foto.jpg (см. в портале)', 'Вложения, доступные службе: 1']);
    expect(lines.join('\n')).not.toContain('4412');
  });

  it('says nothing of the files, not even their number, to a blind contractor', () => {
    expect(chatLetterFileLines({ ...BOTH, contractorBlind: true }, 'contractor')).toEqual([]);
    // The cut is the contractor's side only: «Ведение» and the in-house executor keep the names.
    expect(chatLetterFileLines({ ...BOTH, contractorBlind: true }, 'internal')).toHaveLength(1);
  });

  it('gives a copy nothing: it does not get the message either', () => {
    expect(chatLetterFileLines(BOTH, 'copy')).toEqual([]);
  });

  it('is empty for a message without files', () => {
    expect(chatLetterFileLines({ ...BOTH, files: [] }, 'internal')).toEqual([]);
    expect(chatLetterFileLines({ ...BOTH, files: undefined }, 'internal')).toEqual([]);
  });
});

const DATA: ServiceLetterData = {
  requestId: '11111111-1111-4111-8111-111111111111',
  num: 14,
  status: 'new',
  isUrgent: false,
  urgencyReason: '',
  description: 'Не печатает',
  responsibleName: 'Иванов Иван',
  responsiblePhone: '+79990000000',
  officeEquipmentId: '22222222-2222-4222-8222-222222222222',
  equipmentName: 'Kyocera M3145',
  equipmentSerialNumber: '',
  equipmentInventoryNumber: '',
  equipmentLocation: '',
  objectCode: 'ОБ-1',
  objectName: 'Площадка',
  currentPlace: null,
  departmentName: 'ИТ',
  attachments: 0,
  authorName: 'Иванов И. И.',
  executorNames: '',
  serviceName: null,
  estimatedTotalAmount: null,
};

describe('the letter bodies carry the lines and never a file', () => {
  const extra: ServiceLetterExtra = { message: BOTH };

  it('the service letter lists the names in its lines and keeps the portal link', () => {
    const letter = renderServiceLetter('service_request_comment', DATA, 'internal', extra);
    expect(letter.text).toContain('Вложения: foto.jpg, schet-4412.pdf (см. в портале)');
    expect(letter.text).toContain('Открыть заявку в портале');
  });

  it('the requester letter hides the name of a file of the service side', () => {
    const letter = renderRequesterLetter('service_request_requester_comment', DATA, extra);
    expect(letter.text).toContain('foto.jpg');
    expect(letter.text).toContain('Вложения, доступные службе: 1');
    expect(letter.text).not.toContain('schet-4412');
    expect(letter.html).not.toContain('schet-4412');
  });
});
