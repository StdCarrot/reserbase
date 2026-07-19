import {
  validateDatabaseNamespace,
  type DatabaseNamespace,
} from "../namespace.js";
import type { MigrationConstructor } from "./migration-constructor.js";
import { createMysqlCompatibilityProofMigration } from "./mysql/0000000000001-compatibility-proof.js";
import { createPostgresCompatibilityProofMigration } from "./postgres/0000000000001-compatibility-proof.js";
import { createSqliteCompatibilityProofMigration } from "./sqlite/0000000000001-compatibility-proof.js";

export function createReserbaseMigrations(
  namespace: DatabaseNamespace,
): MigrationConstructor[] {
  const validatedNamespace = validateDatabaseNamespace(namespace);
  const migration = validatedNamespace.dialect === "postgres"
    ? createPostgresCompatibilityProofMigration(validatedNamespace)
    : validatedNamespace.dialect === "mysql"
      ? createMysqlCompatibilityProofMigration(validatedNamespace)
      : createSqliteCompatibilityProofMigration(validatedNamespace);

  const migrations = [migration];

  Object.freeze(migrations);
  return migrations;
}
