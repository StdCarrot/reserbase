import type { MaintenanceJobStore } from "@reserbase/core";
import { boundedPositiveInteger } from "./handler-input.js";

export const AUDIT_RETENTION_MAINTENANCE_JOB_ID = "maintenance.audit-retention";
export function createAuditRetentionMaintenanceHandler(config: Readonly<{ store: MaintenanceJobStore; auditRetentionSeconds: number; idempotencyRetentionSeconds: number; batchSize: number }>) {
  const batchSize = boundedPositiveInteger(config.batchSize, "Retention batch size", 100);
  const auditRetentionSeconds = boundedPositiveInteger(config.auditRetentionSeconds, "Audit retention", 10 * 366 * 24 * 3_600);
  const idempotencyRetentionSeconds = boundedPositiveInteger(config.idempotencyRetentionSeconds, "Idempotency retention", 10 * 366 * 24 * 3_600);
  return Object.freeze({
    jobId: AUDIT_RETENTION_MAINTENANCE_JOB_ID,
    run(signal?: AbortSignal) {
      return config.store.deleteAuditAndIdempotencyRecords({
        auditRetentionSeconds, batchSize, idempotencyRetentionSeconds,
        ...(signal === undefined ? {} : { signal }),
      });
    },
  });
}
