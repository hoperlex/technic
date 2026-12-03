import type { ServiceRequestDto } from '@technic/contracts';
import { ServiceConsumablesTable } from '@entities/service-request';

/**
 * The «Расходники» tab of an old consumables request: the composition, read-only (ADR 0257,
 * section 3).
 *
 * It had a button here that opened the composition window for the executor. The button left with
 * the window: new requests are repairs only (the create form fixes the kind), and the owner's
 * decision for the old consumables is that they are looked at, not edited — the operator closes them
 * through «Решена», and what was issued earlier by the issue mark stays a fact.
 */
export function ServiceRequestConsumablesTab({ request }: { request: ServiceRequestDto }) {
  return <ServiceConsumablesTable lines={request.consumables} />;
}
