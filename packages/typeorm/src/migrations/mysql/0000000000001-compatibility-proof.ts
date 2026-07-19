import type { MigrationInterface, QueryRunner } from "typeorm";

import { compatibilityProofBaseTableName } from "../../entities/compatibility-proof.js";
import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../../namespace.js";
import type { MigrationConstructor } from "../migration-constructor.js";
import {
  assertStableDatabaseNamespace,
  compatibilityMigrationName,
} from "../namespace-guard.js";

type MysqlNamespace = Extract<DatabaseNamespace, { dialect: "mysql" }>;

export function createMysqlCompatibilityProofMigration(
  namespace: MysqlNamespace,
): MigrationConstructor {
  const tableName = namespaceTableName(
    namespace,
    compatibilityProofBaseTableName,
  );
  const qualifiedTableName = namespace.strategy === "database"
    ? `\`${namespace.database}\`.\`${tableName}\``
    : `\`${tableName}\``;
  const migrationName = compatibilityMigrationName(namespace);

  return class CompatibilityProof0000000000001 implements MigrationInterface {
    readonly name = migrationName;

    async up(queryRunner: QueryRunner) {
      await assertStableDatabaseNamespace(queryRunner, migrationName);
      await queryRunner.query(
        `CREATE TABLE ${qualifiedTableName} (`
          + `\`id\` varchar(64) NOT NULL, `
          + `\`value\` varchar(255) NOT NULL, `
          + `PRIMARY KEY (\`id\`)`
          + `) ENGINE=InnoDB`,
      );
    }

    async down(queryRunner: QueryRunner) {
      await queryRunner.query(`DROP TABLE ${qualifiedTableName}`);
    }
  };
}
