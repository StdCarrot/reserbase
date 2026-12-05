export interface MaintenanceBatchResult {
  readonly affected: number;
  readonly hasMore: boolean;
}

export interface MaintenanceJobStore {
  expireBookingHolds(input: Readonly<{ batchSize: number }>): Promise<MaintenanceBatchResult>;
  materializeOccurrences(input: Readonly<{
    batchSize: number;
    forwardWindowSeconds: number;
  }>): Promise<MaintenanceBatchResult>;
  deleteCalendarTombstones(input: Readonly<{
    batchSize: number;
    retentionSeconds: number;
  }>): Promise<MaintenanceBatchResult>;
  deleteAuditAndIdempotencyRecords(input: Readonly<{
    auditRetentionSeconds: number;
    batchSize: number;
    idempotencyRetentionSeconds: number;
    signal?: AbortSignal;
  }>): Promise<MaintenanceBatchResult>;
}
