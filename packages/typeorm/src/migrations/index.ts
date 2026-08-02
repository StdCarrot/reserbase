import {
  validateDatabaseNamespace,
  type DatabaseNamespace,
} from "../namespace.js";
import type { MigrationConstructor } from "./migration-constructor.js";
import { createMysqlCompatibilityProofMigration } from "./mysql/0000000000001-compatibility-proof.js";
import { createMysqlTenancyCatalogMigration } from "./mysql/0000000000003-tenancy-catalog.js";
import { createMysqlAuditIdempotencyMigration } from "./mysql/0000000000004-audit-idempotency.js";
import { createMysqlReservationInventoryMigration } from "./mysql/0000000000005-reservation-inventory.js";
import { createMysqlOccurrenceInventoryMigration } from "./mysql/0000000000006-occurrence-inventory.js";
import { createMysqlResourceRequirementsMigration } from "./mysql/0000000000007-resource-requirements.js";
import { createPostgresCompatibilityProofMigration } from "./postgres/0000000000001-compatibility-proof.js";
import { createPostgresTenancyCatalogMigration } from "./postgres/0000000000003-tenancy-catalog.js";
import { createPostgresAuditIdempotencyMigration } from "./postgres/0000000000004-audit-idempotency.js";
import { createPostgresReservationInventoryMigration } from "./postgres/0000000000005-reservation-inventory.js";
import { createPostgresOccurrenceInventoryMigration } from "./postgres/0000000000006-occurrence-inventory.js";
import { createPostgresResourceRequirementsMigration } from "./postgres/0000000000007-resource-requirements.js";
import { createSqliteCompatibilityProofMigration } from "./sqlite/0000000000001-compatibility-proof.js";
import { createSqliteProtocolRecordMigration } from "./sqlite/0000000000002-protocol-record.js";
import { createSqliteTenancyCatalogMigration } from "./sqlite/0000000000003-tenancy-catalog.js";
import { createSqliteAuditIdempotencyMigration } from "./sqlite/0000000000004-audit-idempotency.js";
import { createSqliteReservationInventoryMigration } from "./sqlite/0000000000005-reservation-inventory.js";
import { createSqliteOccurrenceInventoryMigration } from "./sqlite/0000000000006-occurrence-inventory.js";
import { createSqliteResourceRequirementsMigration } from "./sqlite/0000000000007-resource-requirements.js";

export function createReserbaseMigrations(
  namespace: DatabaseNamespace,
): MigrationConstructor[] {
  const validatedNamespace = validateDatabaseNamespace(namespace);
  const migrations = validatedNamespace.dialect === "postgres"
    ? [
        createPostgresCompatibilityProofMigration(validatedNamespace),
        createPostgresTenancyCatalogMigration(validatedNamespace),
        createPostgresAuditIdempotencyMigration(validatedNamespace),
        createPostgresReservationInventoryMigration(validatedNamespace),
        createPostgresOccurrenceInventoryMigration(validatedNamespace),
        createPostgresResourceRequirementsMigration(validatedNamespace),
      ]
    : validatedNamespace.dialect === "mysql"
      ? [
          createMysqlCompatibilityProofMigration(validatedNamespace),
          createMysqlTenancyCatalogMigration(validatedNamespace),
          createMysqlAuditIdempotencyMigration(validatedNamespace),
          createMysqlReservationInventoryMigration(validatedNamespace),
          createMysqlOccurrenceInventoryMigration(validatedNamespace),
          createMysqlResourceRequirementsMigration(validatedNamespace),
        ]
      : [
          createSqliteCompatibilityProofMigration(validatedNamespace),
          createSqliteProtocolRecordMigration(validatedNamespace),
          createSqliteTenancyCatalogMigration(validatedNamespace),
          createSqliteAuditIdempotencyMigration(validatedNamespace),
          createSqliteReservationInventoryMigration(validatedNamespace),
          createSqliteOccurrenceInventoryMigration(validatedNamespace),
          createSqliteResourceRequirementsMigration(validatedNamespace),
        ];

  Object.freeze(migrations);
  return migrations;
}
