import { describe, expect, it } from 'vitest';

/**
 * The «Где стоит» line of the candidate letter (ADR 0253): the site goes by its name only — the
 * customer removed object codes from office-equipment text, and the same wording is used by the
 * request letters (`officeEquipmentPlaceWords`). The letter is rendered from `CandidateLetterData`
 * alone, so no database is needed; the file pins what a reader of the letter sees.
 */

// The config is read from the environment at import time, and the module pulls the database client
// in with it; the render itself never touches the database.
Object.assign(process.env, {
  NODE_ENV: 'test',
  PUBLIC_ORIGIN: 'https://portal.test',
  DATABASE_URL: 'postgres://user:pass@localhost:5432/technic_test',
  JWT_PUBLIC_KEY_PEM: '-----BEGIN PUBLIC KEY-----\ntest\n-----END PUBLIC KEY-----',
  COOKIE_SECRET: 'test-cookie-secret-value',
  CSRF_SECRET: 'test-csrf-secret-value',
  S3_ENDPOINT: 'https://s3.test.local',
  S3_BUCKET: 'test-bucket',
  S3_ACCESS_KEY_ID: 'test-key',
  S3_SECRET_ACCESS_KEY: 'test-secret',
});

const { renderCandidateLetter } = await import('../src/services/office-equipment-candidate-mail');
type CandidateLetterData = Parameters<typeof renderCandidateLetter>[1];

const DATA: CandidateLetterData = {
  candidateId: '11111111-1111-1111-1111-111111111111',
  status: 'pending',
  typeName: 'МФУ',
  declaredModel: 'Kyocera ECOSYS M3145',
  serialNumber: '',
  inventoryNumber: '0012345',
  objectId: '22222222-2222-2222-2222-222222222222',
  objectName: 'ЖК Северный',
  location: 'каб. 214',
  comment: '',
  authorId: '33333333-3333-3333-3333-333333333333',
  authorName: 'Штабов С. И.',
  authorDepartmentId: null,
  authorDepartmentName: null,
  decisionReason: '',
  resultTitle: null,
  requestId: null,
  requestNum: null,
};

describe('письмо о сообщении «аппарата нет в справочнике»', () => {
  it('«Где стоит» называет площадку по наименованию, без кода и тире', () => {
    const letter = renderCandidateLetter('office_equipment_candidate_pending', DATA, 'internal');
    expect(letter.text).toContain('Где стоит: ЖК Северный, каб. 214');
    expect(letter.text).not.toContain('ЖК Северный —');
    expect(letter.text).not.toContain('— ЖК Северный');
  });

  it('копия и подрядчик места не получают вовсе', () => {
    // The letter's audience rules did not change: only the internal body names the place.
    for (const audience of ['copy', 'contractor'] as const) {
      const letter = renderCandidateLetter('office_equipment_candidate_pending', DATA, audience);
      expect(letter.text).not.toContain('Где стоит');
    }
  });
});
