import type { MaintenanceJobStore } from "@reserbase/core";
import { boundedPositiveInteger } from "./handler-input.js";

export const CALENDAR_SYNC_CLEANUP_JOB_ID = "maintenance.calendar-sync-cleanup";
export function createCalendarSyncCleanupHandler(config: Readonly<{ store: MaintenanceJobStore; batchSize: number; retentionSeconds: number }>) {
  const batchSize = boundedPositiveInteger(config.batchSize, "Calendar cleanup batch size", 100);
  const retentionSeconds = boundedPositiveInteger(config.retentionSeconds, "Calendar retention", 10 * 366 * 24 * 3_600);
  return Object.freeze({ jobId: CALENDAR_SYNC_CLEANUP_JOB_ID, run() { return config.store.deleteCalendarTombstones({ batchSize, retentionSeconds }); } });
}
