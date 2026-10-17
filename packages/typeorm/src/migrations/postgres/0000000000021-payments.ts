import type { MigrationInterface, QueryRunner } from "typeorm";

import { type DatabaseNamespace } from "../../namespace.js";
import { downPayments, upPayments } from "../payments.js";

export function createPostgresPaymentsMigration(namespace: DatabaseNamespace) {
  return class ReserbasePostgresPayments0000000000021 implements MigrationInterface {
    name = "ReserbasePostgresPayments_0000000000021";
    up(queryRunner: QueryRunner) { return upPayments(queryRunner, namespace); }
    down(queryRunner: QueryRunner) { return downPayments(queryRunner, namespace); }
  };
}
