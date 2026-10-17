import type { MigrationInterface, QueryRunner } from "typeorm";

import { type DatabaseNamespace } from "../../namespace.js";
import { downPayments, upPayments } from "../payments.js";

export function createSqlitePaymentsMigration(namespace: DatabaseNamespace) {
  return class ReserbaseSqlitePayments0000000000021 implements MigrationInterface {
    name = "ReserbaseSqlitePayments_0000000000021";
    up(queryRunner: QueryRunner) { return upPayments(queryRunner, namespace); }
    down(queryRunner: QueryRunner) { return downPayments(queryRunner, namespace); }
  };
}
