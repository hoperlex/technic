import type { ServiceFileKind } from '@technic/contracts';

/**
 * How many documents of each kind are filed to a request. The portal no longer asks whether a
 * request is "awaiting documents": since ADR 0257 no closing document is required of anyone, so the
 * question has one answer and the list shows only what is filed. The contracts predicates
 * (`serviceRequestNeedsClosingDocument`, `hasServiceClosingDocument`) stay for the server and its
 * matrix test; a portal copy of them would only diverge from the server.
 */
export function serviceDocumentCounts(
  files: readonly { kind: ServiceFileKind }[],
): Partial<Record<ServiceFileKind, number>> {
  const counts: Partial<Record<ServiceFileKind, number>> = {};
  for (const file of files) counts[file.kind] = (counts[file.kind] ?? 0) + 1;
  return counts;
}
