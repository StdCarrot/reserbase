import type { QueryRunner } from "typeorm";

import { databaseNamespaceFingerprint } from "../namespace-fingerprint.js";
import type { DatabaseNamespace } from "../namespace.js";

const compatibilityMigrationPrefix = "ReserbaseCompatibilityProof_";
const compatibilityMigrationSuffix = "_0000000000001";
const legacyCompatibilityMigrationName = "CompatibilityProof0000000000001";
const compatibilityMigrationNamePattern =
  /^ReserbaseCompatibilityProof_[0-9a-f]{64}_0000000000001$/;

export const namespaceDriftMessage =
  "Database namespace drift detected; changing the configured namespace requires an explicit data migration";

export function compatibilityMigrationName(namespace: DatabaseNamespace) {
  return compatibilityMigrationPrefix
    + databaseNamespaceFingerprint(namespace)
    + compatibilityMigrationSuffix;
}

function isCompatibilityMigrationName(name: string) {
  return name === legacyCompatibilityMigrationName
    || compatibilityMigrationNamePattern.test(name);
}

export async function assertStableDatabaseNamespace(
  queryRunner: QueryRunner,
  expectedMigrationName: string,
) {
  const dataSource = queryRunner.dataSource;
  const migrationTableName = dataSource.options.migrationsTableName
    ?? "migrations";
  const migrationTablePath = dataSource.driver.buildTableName(
    migrationTableName,
    dataSource.driver.schema,
    dataSource.driver.database,
  );
  const rows = await queryRunner.manager
    .createQueryBuilder()
    .select("migration.name", "name")
    .from(migrationTablePath, "migration")
    .getRawMany<{ name: string }>();
  const appliedNamespaceMigrations = rows
    .map(({ name }) => name)
    .filter(isCompatibilityMigrationName);

  // TypeORM persists this identity after up and removes it after down.
  if (
    appliedNamespaceMigrations.length > 1
    || (
      appliedNamespaceMigrations.length === 1
      && appliedNamespaceMigrations[0] !== expectedMigrationName
    )
  ) {
    throw new Error(namespaceDriftMessage);
  }
}
