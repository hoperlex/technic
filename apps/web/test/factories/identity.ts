import type {
  IdentityRequestDto,
  IdentityRequestListDto,
  IdentityRequestSyncResultDto,
  IdentityUserHintDto,
  UserAccountDto,
  UserIdentityDto,
} from '@technic/contracts';

/**
 * su10 access requests and linked accounts (ADR 0266) for the scenario tests of the tab
 * «Заявки на доступ» and of the users registry marks.
 *
 * The request defaults to the most common row: waiting, found in the access group before the first
 * sign-in, still in the group, no hint. A scenario that needs another state names exactly the
 * fields that make it so.
 */
export function identityRequest(overrides: Partial<IdentityRequestDto> = {}): IdentityRequestDto {
  return {
    id: 'req-1',
    subject: '9f1c2d3e-0000-4000-8000-000000000001',
    email: 'petrov@su10.ru',
    fullName: 'Петров Пётр Петрович',
    status: 'pending',
    origin: 'kc_sync',
    createdAt: '2026-12-10T08:00:00.000Z',
    firstSeenAt: null,
    lastSeenAt: null,
    decidedBy: null,
    decidedByName: null,
    decidedAt: null,
    linkedUser: null,
    linkedAccessRevokedAt: null,
    autoLinkBlockedAt: null,
    inGroup: true,
    linkedAutomatically: false,
    hints: [],
    ...overrides,
  };
}

export function identityHint(overrides: Partial<IdentityUserHintDto> = {}): IdentityUserHintDto {
  return {
    userId: 'u-hint',
    fullName: 'Петров Пётр',
    email: 'p.petrov@example.test',
    role: 'manager',
    isActive: true,
    lastLoginAt: '2026-12-01T09:30:00.000Z',
    matchedBy: ['name'],
    ...overrides,
  };
}

export const requestList = (
  items: IdentityRequestDto[],
  hold: IdentityRequestListDto['hold'] = null,
): IdentityRequestListDto => ({ items, hold });

export const syncResult = (
  overrides: Partial<IdentityRequestSyncResultDto> = {},
): IdentityRequestSyncResultDto => ({
  outcome: 'applied',
  created: 0,
  linked: 0,
  updated: 0,
  withdrawn: 0,
  revoked: 0,
  restored: 0,
  conflicts: 0,
  held: 0,
  failed: 0,
  failedPhases: [],
  ...overrides,
});

export const linkBlock = (overrides: Partial<UserIdentityDto> = {}): UserIdentityDto => ({
  linked: true,
  source: 'email',
  kcEmail: null,
  kcFullName: null,
  accessRevokedAt: null,
  ...overrides,
});

/** An employee account as the registry lists it; `identity` is the su10 block under test. */
export function accountWithIdentity(overrides: Partial<UserAccountDto> = {}): UserAccountDto {
  return {
    id: 'u-1',
    email: 'manager@example.test',
    lastName: 'Менеджеров',
    firstName: 'Максим',
    middleName: 'Петрович',
    fullName: 'Менеджеров Максим Петрович',
    phone: '',
    requestedRole: null,
    requestedObject: '',
    requestedCompany: '',
    requestedComment: '',
    role: 'manager',
    isActive: true,
    mustChangePassword: false,
    emailVerifiedAt: '2026-08-01T10:00:00.000Z',
    constructionObjects: [],
    departments: [],
    approvalDepartments: [],
    addons: [],
    grantCodes: [],
    grants: [],
    permissions: [],
    counterpartyId: null,
    counterpartyName: null,
    counterpartyType: null,
    person: null,
    identity: null,
    deletedAt: null,
    createdAt: '2026-08-01T10:00:00.000Z',
    updatedAt: '2026-08-01T10:00:00.000Z',
    ...overrides,
  };
}
