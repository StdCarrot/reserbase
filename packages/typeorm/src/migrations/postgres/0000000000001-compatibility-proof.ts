import type { MigrationInterface, QueryRunner } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../../namespace.js";
import { compatibilityProofBaseTableName } from "../../entities/compatibility-proof.js";
import type { MigrationConstructor } from "../migration-constructor.js";
import {
  assertStableDatabaseNamespace,
  compatibilityMigrationName,
} from "../namespace-guard.js";

type PostgresNamespace = Extract<
  DatabaseNamespace,
  { dialect: "postgres" }
>;

export function createPostgresCompatibilityProofMigration(
  namespace: PostgresNamespace,
): MigrationConstructor {
  const tableName = namespaceTableName(
    namespace,
    compatibilityProofBaseTableName,
  );
  const qualifiedTableName = `"${namespace.schema}"."${tableName}"`;
  const migrationName = compatibilityMigrationName(namespace);

  return class CompatibilityProof0000000000001 implements MigrationInterface {
    readonly name = migrationName;

    async up(queryRunner: QueryRunner) {
      await assertStableDatabaseNamespace(queryRunner, migrationName);
      await queryRunner.query(`CREATE SCHEMA "${namespace.schema}"`);
      await queryRunner.query(
        `CREATE TABLE ${qualifiedTableName} (`
          + `"id" varchar(64) NOT NULL, `
          + `"value" varchar(255) NOT NULL, `
          + `CONSTRAINT "PK_${tableName}_id" PRIMARY KEY ("id")`
          + `)`,
      );
    }

    async down(queryRunner: QueryRunner) {
      await queryRunner.query(`DROP TABLE ${qualifiedTableName}`);
      await queryRunner.query(`DROP SCHEMA "${namespace.schema}"`);
    }
  };
}
