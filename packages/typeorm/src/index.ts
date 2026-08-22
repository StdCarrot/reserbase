export { createReserbaseDataSourceConfiguration } from "./data-source.js";
export { createReserbaseEntities } from "./entities/index.js";
export type {
  ResourceRecord,
  ServiceOfferingRecord,
} from "./entities/index.js";
export {
  createDatabaseNamespace,
  type DatabaseNamespace,
  type DatabaseNamespaceConfig,
} from "./namespace.js";
export { createReserbaseMigrations } from "./migrations/index.js";
export { createTypeOrmAuditRepository } from "./repositories/audit-repository.js";
export {
  createTypeOrmBookingSeriesRepository,
  prepareTypeOrmBookingSeriesCreate,
  runTypeOrmBookingSeriesTransaction,
  type TypeOrmBookingSeriesRepository,
  type TypeOrmBookingSeriesRepositoryOptions,
} from "./repositories/booking-series-repository.js";
export {
  createTypeOrmBookingTransitionRepository,
  runTypeOrmBookingTransitionTransaction,
  type BookingTransitionApplyOptions,
  type TypeOrmBookingTransitionRepository,
} from "./repositories/booking-transition-repository.js";
export { createTypeOrmIdempotencyRepository } from "./repositories/idempotency-repository.js";
export {
  createTypeOrmOnDemandInventoryRepository,
} from "./repositories/on-demand-inventory-repository.js";
export {
  createTypeOrmOccurrenceInventoryRepository,
} from "./repositories/occurrence-inventory-repository.js";
export {
  createTypeOrmResourceRequirementRepository,
} from "./repositories/resource-requirement-repository.js";
export {
  isTransientInventoryError,
  retryInventoryTransaction,
  type InventoryRetryOptions,
} from "./repositories/inventory-retry.js";
export { createTypeOrmScheduleRepository } from "./repositories/schedule-repository.js";
export {
  createTypeOrmWaitlistRepository,
} from "./repositories/waitlist-repository.js";
export {
  createTypeOrmTenancyRepositories,
  type TypeOrmTenancyRepositories,
} from "./repositories/create-tenancy-repositories.js";

export const packageName = "@reserbase/typeorm" as const;
