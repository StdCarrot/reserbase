import {
  validateDatabaseNamespace,
  type DatabaseNamespace,
} from "../namespace.js";
import type { MigrationConstructor } from "./migration-constructor.js";
import { createMysqlCompatibilityProofMigration } from "./mysql/0000000000001-compatibility-proof.js";
import { createPostgresCompatibilityProofMigration } from "./postgres/0000000000001-compatibility-proof.js";
import { createSqliteCompatibilityProofMigration } from "./sqlite/0000000000001-compatibility-proof.js";
import { createSqliteProtocolRecordMigration } from "./sqlite/0000000000002-protocol-record.js";

export function createReserbaseMigrations(
  namespace: DatabaseNamespace,
): MigrationConstructor[] {
  const validatedNamespace = validateDatabaseNamespace(namespace);
  const migrations = validatedNamespace.dialect === "postgres"
    ? [createPostgresCompatibilityProofMigration(validatedNamespace)]
    : validatedNamespace.dialect === "mysql"
      ? [createMysqlCompatibilityProofMigration(validatedNamespace)]
      : [
          createSqliteCompatibilityProofMigration(validatedNamespace),
          createSqliteProtocolRecordMigration(validatedNamespace),
        ];

  Object.freeze(migrations);
  return migrations;
}
