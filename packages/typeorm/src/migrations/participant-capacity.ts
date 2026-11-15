import type { QueryRunner } from "typeorm";

import { resourceRequirementBaseTableName } from "../entities/resource-requirement.js";
import { enumCheckExpression, quotedColumn } from "../entities/tenancy-schema.js";
import { databaseNamespaceFingerprint } from "../namespace-fingerprint.js";
import { namespaceTableName, type DatabaseNamespace } from "../namespace.js";
import type { MigrationConstructor } from "./migration-constructor.js";
import { assertStableDatabaseNamespace, compatibilityMigrationName } from "./namespace-guard.js";

export function createParticipantCapacityMigration(namespace: DatabaseNamespace): MigrationConstructor {
  const name = `ReserbaseParticipantCapacity_${databaseNamespaceFingerprint(namespace)}_0000000000022`;
  const localTable = quotedColumn(namespace, namespaceTableName(namespace, resourceRequirementBaseTableName));
  const schema = namespace.strategy === "schema" ? namespace.schema
    : namespace.strategy === "database" ? namespace.database : undefined;
  const table = schema === undefined ? localTable : `${quotedColumn(namespace, schema)}.${localTable}`;
  const column = quotedColumn(namespace, "capacity_unit_basis");
  const valid = enumCheckExpression(namespace, "capacity_unit_basis", ["PER_BOOKING", "PER_PARTICIPANT"]);

  return class ParticipantCapacity0000000000022 {
    readonly name = name;

    async up(queryRunner: QueryRunner) {
      await assertStableDatabaseNamespace(queryRunner, compatibilityMigrationName(namespace));
      await queryRunner.query(
        `ALTER TABLE ${table} ADD COLUMN ${column} varchar(16) NOT NULL DEFAULT 'PER_BOOKING' CHECK (${valid})`,
      );
    }

    async down() {
      throw new Error("Participant capacity is a forward-only migration.");
    }
  };
}
