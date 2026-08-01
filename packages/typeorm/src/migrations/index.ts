import {
  validateDatabaseNamespace,
  type DatabaseNamespace,
} from "../namespace.js";
import type { MigrationConstructor } from "./migration-constructor.js";
import { createMysqlCompatibilityProofMigration } from "./mysql/0000000000001-compatibility-proof.js";
import { createMysqlTenancyCatalogMigration } from "./mysql/0000000000003-tenancy-catalog.js";
import { createMysqlAuditIdempotencyMigration } from "./mysql/0000000000004-audit-idempotency.js";
import { createPostgresCompatibilityProofMigration } from "./postgres/0000000000001-compatibility-proof.js";
import { createPostgresTenancyCatalogMigration } from "./postgres/0000000000003-tenancy-catalog.js";
import { createPostgresAuditIdempotencyMigration } from "./postgres/0000000000004-audit-idempotency.js";
import { createSqliteCompatibilityProofMigration } from "./sqlite/0000000000001-compatibility-proof.js";
import { createSqliteProtocolRecordMigration } from "./sqlite/0000000000002-protocol-record.js";
import { createSqliteTenancyCatalogMigration } from "./sqlite/0000000000003-tenancy-catalog.js";
import { createSqliteAuditIdempotencyMigration } from "./sqlite/0000000000004-audit-idempotency.js";

export function createReserbaseMigrations(
  namespace: DatabaseNamespace,
): MigrationConstructor[] {
  const validatedNamespace = validateDatabaseNamespace(namespace);
  const migrations = validatedNamespace.dialect === "postgres"
    ? [
        createPostgresCompatibilityProofMigration(validatedNamespace),
        createPostgresTenancyCatalogMigration(validatedNamespace),
        createPostgresAuditIdempotencyMigration(validatedNamespace),
      ]
    : validatedNamespace.dialect === "mysql"
      ? [
          createMysqlCompatibilityProofMigration(validatedNamespace),
          createMysqlTenancyCatalogMigration(validatedNamespace),
          createMysqlAuditIdempotencyMigration(validatedNamespace),
        ]
      : [
          createSqliteCompatibilityProofMigration(validatedNamespace),
          createSqliteProtocolRecordMigration(validatedNamespace),
          createSqliteTenancyCatalogMigration(validatedNamespace),
          createSqliteAuditIdempotencyMigration(validatedNamespace),
        ];

  Object.freeze(migrations);
  return migrations;
}
