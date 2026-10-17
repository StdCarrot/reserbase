import type { MigrationInterface, QueryRunner } from "typeorm";

import { type DatabaseNamespace } from "../../namespace.js";
import { downPayments, upPayments } from "../payments.js";

export function createMysqlPaymentsMigration(namespace: DatabaseNamespace) {
  return class ReserbaseMysqlPayments0000000000021 implements MigrationInterface {
    name = "ReserbaseMysqlPayments_0000000000021";
    up(queryRunner: QueryRunner) { return upPayments(queryRunner, namespace); }
    down(queryRunner: QueryRunner) { return downPayments(queryRunner, namespace); }
  };
}
