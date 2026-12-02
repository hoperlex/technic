import {
  serviceRequestDisplayStatus,
  type ServiceRequestDto,
  type ServiceRequestStatus,
} from '@technic/contracts';

/**
 * The status of a request as the portal names it: `new` with executors is «Назначена» (ADR 0252).
 *
 * The rule lives in contracts (`serviceRequestDisplayStatus`); this adapter only translates the card
 * into the pair of facts the rule reads — the same translation `serviceActionRow` does for the
 * action predicates, kept here so the entity's own tag need not import from a page. A hand-written
 * `status === 'new' && executors.length > 0` in some cell would forget the contractor company,
 * which has no named rows, and call a request handed to it «Новая».
 */
export function serviceRequestDisplayStatusOf(
  request: Pick<ServiceRequestDto, 'status' | 'service' | 'executors'>,
): ServiceRequestStatus {
  return serviceRequestDisplayStatus({
    status: request.status,
    serviceCounterpartyId: request.service?.id ?? null,
    executorCount: request.executors.length,
  });
}
