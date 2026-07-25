export { createReserbaseDataSourceConfiguration } from "./data-source.js";
export { createReserbaseEntities } from "./entities/index.js";
export {
  createDatabaseNamespace,
  type DatabaseNamespace,
  type DatabaseNamespaceConfig,
} from "./namespace.js";
export { createReserbaseMigrations } from "./migrations/index.js";
export {
  createTypeOrmTenancyRepositories,
  type TypeOrmTenancyRepositories,
} from "./repositories/create-tenancy-repositories.js";

export const packageName = "@reserbase/typeorm" as const;
