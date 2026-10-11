import type { MaintenanceJobStore } from "@reserbase/core";
import { boundedPositiveInteger } from "./handler-input.js";

export const EXPIRED_HOLD_CLEANUP_JOB_ID = "maintenance.expired-hold-cleanup";
export function createExpiredHoldCleanupHandler(config: Readonly<{ store: MaintenanceJobStore; batchSize: number }>) {
  const batchSize = boundedPositiveInteger(config.batchSize, "Expired-hold batch size", 100);
  return Object.freeze({ jobId: EXPIRED_HOLD_CLEANUP_JOB_ID, run() { return config.store.expireBookingHolds({ batchSize }); } });
}
