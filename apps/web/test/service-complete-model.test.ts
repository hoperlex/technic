import { describe, expect, it } from 'vitest';
import dayjs from 'dayjs';
import type { ServiceRequestConsumableDto, ServiceRequestItemDto } from '@technic/contracts';
import { SERVICE_COUNTERPARTY, serviceRequest } from './factories/service';
import {
  completeBody,
  completeFormValues,
  completeIssue,
  completeMode,
  type CompleteFormValues,
} from '../src/features/service-complete/model/completeForm';

/**
 * The close-works window's pure half: which mode a request closes in, what body a state makes and
 * which fault the window names first (ADR 0257, section 3). The window itself is pinned by
 * `service-complete-body.test.tsx`; here the same mapping is checked without a render.
 *
 * The estimate rows, the act discount and the computed total left the window with the estimate
 * circle, so the cases of the former model — the money question, a performed row whose fact was
 * erased, a positive discount, a total above the agreed estimate — are gone with the code they
 * pinned.
 */

const DAY = dayjs('2026-10-05');

function item(over: Partial<ServiceRequestItemDto> = {}): ServiceRequestItemDto {
  return {
    id: 'sri-1',
    kind: 'part',
    name: 'Ролик подачи',
    quantity: 2,
    unitPrice: 900,
    amount: 1800,
    performed: null,
    actualQuantity: null,
    actualAmount: null,
    warrantyMonths: 6,
    warrantyUntil: null,
    warrantyUntilManual: false,
    ...over,
  };
}

function line(over: Partial<ServiceRequestConsumableDto> = {}): ServiceRequestConsumableDto {
  return {
    id: 'src-1',
    consumableId: 'oec-1',
    code: 'Д0000093569',
    name: 'Тонер Ricoh 201',
    color: null,
    requestedQuantity: 2,
    issuedQuantity: null,
    issueNote: '',
    ...over,
  };
}

// A repair of a contractor that still carries the rows of an old estimate: they are history.
const repair = serviceRequest({
  status: 'in_work',
  service: { ...SERVICE_COUNTERPARTY },
  estimateFormat: 'items',
  estimatedTotalAmount: 2100,
  items: [item()],
  consumables: [],
});

const consumables = serviceRequest({
  kind: 'consumable',
  status: 'in_work',
  service: null,
  consumables: [line()],
});

function values(over: Partial<CompleteFormValues> = {}): CompleteFormValues {
  return { ...completeFormValues(repair, DAY), ...over };
}

describe('completeMode: a repair, or one of the two kinds of consumables', () => {
  it('every repair closes by a date and words, with or without a contractor and rows', () => {
    expect(completeMode(repair)).toBe('repair');
    expect(completeMode({ ...repair, service: null })).toBe('repair');
    expect(completeMode({ ...repair, estimateFormat: 'document' })).toBe('repair');
  });

  it('consumables from our own shelf mark the issue, those of a contractor only hand over', () => {
    expect(completeMode(consumables)).toBe('consumable');
    expect(completeMode({ ...consumables, service: { ...SERVICE_COUNTERPARTY } })).toBe('supplied');
  });
});

describe('completeBody: the closing body for a form state', () => {
  it('a repair sends a date and trimmed words, and never the rows of an old estimate', () => {
    expect(JSON.stringify(completeBody(values({ comment: '  готово  ' }), 'repair', 7))).toBe(
      '{"completedOn":"2026-10-05","items":[],"adjustmentReason":"","comment":"готово","version":7}',
    );
  });

  it('consumables are sent for our own shelf only', () => {
    const state = { ...completeFormValues(consumables, DAY), comment: ' ок ' };
    expect(JSON.stringify(completeBody(state, 'consumable', 1))).toBe(
      '{"completedOn":"2026-10-05","items":[],"consumables":[' +
        '{"id":"src-1","issuedQuantity":2,"issueNote":""}' +
        '],"adjustmentReason":"","comment":"ок","version":1}',
    );
    expect(JSON.stringify(completeBody(state, 'supplied', 1))).toBe(
      '{"completedOn":"2026-10-05","items":[],"adjustmentReason":"","comment":"ок","version":1}',
    );
  });
});

describe('completeIssue: the first fault', () => {
  it('a repair has none: the date is preset and the words are optional', () => {
    expect(completeIssue(values(), 'repair')).toBeNull();
    expect(completeIssue(values(), 'supplied')).toBeNull();
  });

  it('consumables name a line issued short without a reason', () => {
    const state = completeFormValues(consumables, DAY);
    state.lines = [{ ...state.lines[0]!, issuedQuantity: 1 }];
    expect(completeIssue(state, 'consumable')).toMatch(/Объясните, почему выдали меньше/);
  });
});
