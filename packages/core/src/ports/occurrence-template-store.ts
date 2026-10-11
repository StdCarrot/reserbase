import type { MaintenanceBatchResult } from "./maintenance-job-store.js";
import type { TrustedOrganizationContext } from "./organization-context.js";
import type { OccurrenceTemplateRevision } from "../inventory/occurrence-template.js";

export interface OccurrenceTemplateMaterializeInput {
  readonly batchSize: number;
  readonly forwardWindowSeconds: number;
}

export interface OccurrenceTemplateStore {
  createRevision(
    context: TrustedOrganizationContext,
    revision: OccurrenceTemplateRevision,
  ): Promise<OccurrenceTemplateRevision>;
  materialize(input: OccurrenceTemplateMaterializeInput): Promise<MaintenanceBatchResult>;
}
