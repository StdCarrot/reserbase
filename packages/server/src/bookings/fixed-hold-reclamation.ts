import type { Booking, TrustedOrganizationContext } from "@reserbase/core";
import { expireFixedOccurrenceHoldsInTransaction, readDatabaseTime } from "@reserbase/typeorm";
import type { DataSource, EntityManager } from "typeorm";

type FixedHoldTarget = Pick<Booking,
  "occurrenceId" | "serviceOfferingId" | "scopeNodeId" | "startInstant" | "endInstant" | "timeZone"
>;

export async function reclaimFixedBookingHolds(
  dataSource: DataSource,
  manager: EntityManager,
  context: TrustedOrganizationContext,
  actorPrincipalId: string,
  targets: readonly FixedHoldTarget[],
): Promise<void> {
  const byOccurrence = new Map(targets.flatMap((target) => (
    target.occurrenceId === null ? [] : [[target.occurrenceId, target] as const]
  )));
  if (byOccurrence.size === 0) return;
  const now = await readDatabaseTime(manager);
  for (const occurrenceId of [...byOccurrence.keys()].sort()) {
    const target = byOccurrence.get(occurrenceId)!;
    const occurrence = await manager.getRepository("ReserbaseOccurrence").findOneBy({
      organizationId: context.organizationId,
      occurrenceId,
      serviceOfferingId: target.serviceOfferingId,
      scopeNodeId: target.scopeNodeId,
      capacityState: "FINITE",
      state: "PUBLISHED",
    });
    if (
      occurrence === null
      || occurrence.startAt.toISOString() !== target.startInstant
      || occurrence.endAt.toISOString() !== target.endInstant
      || occurrence.timeZone !== target.timeZone
    ) continue;
    await expireFixedOccurrenceHoldsInTransaction(dataSource, manager, {
      organizationId: context.organizationId,
      serviceOfferingId: target.serviceOfferingId,
      occurrenceId,
      actorPrincipalId,
      now,
      requestId: context.requestId,
    });
  }
}
