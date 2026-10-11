import type { MaintenanceJobStore } from "@reserbase/core";
import { boundedPositiveInteger } from "./handler-input.js";

export const OCCURRENCE_TEMPLATE_MATERIALIZATION_JOB_ID = "maintenance.occurrence-template-materialization";
export function createOccurrenceTemplateMaterializationHandler(config: Readonly<{ store: MaintenanceJobStore; batchSize: number; forwardWindowSeconds: number }>) {
  const batchSize = boundedPositiveInteger(config.batchSize, "Occurrence materialization batch size", 100);
  const forwardWindowSeconds = boundedPositiveInteger(config.forwardWindowSeconds, "Occurrence forward window", 366 * 24 * 3_600);
  return Object.freeze({ jobId: OCCURRENCE_TEMPLATE_MATERIALIZATION_JOB_ID, run() { return config.store.materializeOccurrences({ batchSize, forwardWindowSeconds }); } });
}
