import { normalizeWebhookResponseContentType } from "@reserbase/core";
import type { QueryRunner } from "typeorm";

import {
  bookingDeliveryEffectBaseTableName,
  webhookSecretRetirementBaseTableName,
} from "../entities/delivery-maintenance.js";
import { notificationDeliveryBaseTableName } from "../entities/notification-delivery.js";
import { webhookDeliveryBaseTableName } from "../entities/webhook-delivery.js";
import { outboxRecordBaseTableName } from "../entities/outbox-record.js";
import { quotedColumn, tenancySchemaObjectName } from "../entities/tenancy-schema.js";
import { databaseNamespaceFingerprint } from "../namespace-fingerprint.js";
import { namespaceTableName, type DatabaseNamespace } from "../namespace.js";
import type { MigrationConstructor } from "./migration-constructor.js";
import { assertStableDatabaseNamespace, compatibilityMigrationName } from "./namespace-guard.js";

async function mysqlEventIdCollation(
  runner: QueryRunner,
  namespace: Extract<DatabaseNamespace, { dialect: "mysql" }>,
) {
  const rows = await runner.query(
    `SELECT COLUMN_TYPE AS columnType, IS_NULLABLE AS nullable,
      CHARACTER_SET_NAME AS characterSet, COLLATION_NAME AS collation
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_NAME = ? AND COLUMN_NAME = 'event_id'`,
    [namespace.strategy === "database" ? namespace.database : null, namespaceTableName(namespace, outboxRecordBaseTableName)],
  ) as Array<{ columnType: string; nullable: string; characterSet: string | null; collation: string | null }>;
  const [column] = rows;
  const mysqlIdentifier = /^[A-Za-z0-9_]+$/u;
  if (rows.length !== 1 || column?.columnType !== "varchar(64)" || column.nullable !== "NO"
    || typeof column.characterSet !== "string" || !mysqlIdentifier.test(column.characterSet)
    || typeof column.collation !== "string" || !mysqlIdentifier.test(column.collation)) {
    throw new Error("Migration 26 requires valid MySQL outbox event_id column metadata.");
  }
  return ` CHARACTER SET ${column.characterSet} COLLATE ${column.collation}`;
}

async function normalizeWebhookResponses(
  runner: QueryRunner,
  table: string,
  quote: (column: string) => string,
) {
  const deliveryId = quote("delivery_id");
  const contentType = quote("response_content_type");
  const batchSize = 100;
  const query = (sql: string, values: Record<string, unknown>) => {
    const [statement, bindings] = runner.connection.driver.escapeQueryWithParameters(sql, values);
    return runner.query(statement, bindings);
  };
  let after = "";
  while (true) {
    const rows = await query(
      `SELECT ${deliveryId} AS ${quote("id")}, ${contentType} AS ${quote("mediaType")} FROM ${table} `
      + `WHERE ${deliveryId} > :after AND ${contentType} IS NOT NULL ORDER BY ${deliveryId} LIMIT ${batchSize}`,
      { after },
    ) as Array<{ id: string; mediaType: string }>;
    const changes = rows.map(({ id, mediaType }) => ({
      id, original: mediaType, normalized: normalizeWebhookResponseContentType(mediaType),
    })).filter(({ original, normalized }) => original !== normalized);
    if (changes.length > 0) {
      const values: Record<string, unknown> = { ids: changes.map(({ id }) => id) };
      const cases = changes.map(({ id, normalized }, index) => {
        values[`id${index}`] = id;
        values[`type${index}`] = normalized;
        return `WHEN :id${index} THEN :type${index}`;
      });
      await query(
        `UPDATE ${table} SET ${contentType} = CASE ${deliveryId} ${cases.join(" ")} ELSE ${contentType} END `
        + `WHERE ${deliveryId} IN (:...ids)`,
        values,
      );
    }
    if (rows.length < batchSize) return;
    after = rows.at(-1)!.id;
  }
}

export function createDeliveryMaintenanceMigration(namespace: DatabaseNamespace): MigrationConstructor {
  const name = `ReserbaseDeliveryMaintenance_${databaseNamespaceFingerprint(namespace)}_0000000000026`;
  const quote = (value: string) => quotedColumn(namespace, value);
  function table(baseName: string) {
    const local = quote(namespaceTableName(namespace, baseName));
    if (namespace.strategy === "schema") return `${quote(namespace.schema)}.${local}`;
    if (namespace.strategy === "database") return `${quote(namespace.database)}.${local}`;
    return local;
  }
  const constraint = (name: string) => quote(tenancySchemaObjectName(namespace, name));
  const effect = table(bookingDeliveryEffectBaseTableName);
  const outbox = table(outboxRecordBaseTableName);
  const retirement = table(webhookSecretRetirementBaseTableName);
  const notification = table(notificationDeliveryBaseTableName);
  const webhook = table(webhookDeliveryBaseTableName);
  const timestamp = namespace.dialect === "postgres" ? "timestamptz"
    : namespace.dialect === "mysql" ? "datetime(3)" : "datetime";
  const engine = namespace.dialect === "mysql" ? " ENGINE=InnoDB" : "";

  return class DeliveryMaintenance0000000000026 {
    readonly name = name;

    async up(queryRunner: QueryRunner) {
      await assertStableDatabaseNamespace(queryRunner, compatibilityMigrationName(namespace));
      const eventIdCollation = namespace.dialect === "mysql"
        ? await mysqlEventIdCollation(queryRunner, namespace)
        : "";
      await queryRunner.query(
        `CREATE TABLE ${effect} (`
        + `${quote("event_id")} varchar(64)${eventIdCollation} NOT NULL, `
        + `${quote("effect_id")} varchar(128) NOT NULL, `
        + `CONSTRAINT ${constraint("pk_booking_delivery_effect")} PRIMARY KEY (${quote("event_id")}, ${quote("effect_id")}), `
        + `CONSTRAINT ${constraint("fk_booking_delivery_effect_event")} FOREIGN KEY (${quote("event_id")}) `
        + `REFERENCES ${outbox} (${quote("event_id")}) ON DELETE CASCADE)${engine}`,
      );
      await queryRunner.query(
        `CREATE TABLE ${retirement} (`
        + `${quote("retirement_id")} varchar(64) NOT NULL, `
        + `${quote("organization_id")} varchar(64) NOT NULL, `
        + `${quote("subscription_id")} varchar(64) NOT NULL, `
        + `${quote("secret_reference")} varchar(512) NOT NULL, `
        + `${quote("secret_key_id")} varchar(128) NOT NULL, `
        + `${quote("available_at")} ${timestamp} NOT NULL, `
        + `CONSTRAINT ${constraint("pk_webhook_secret_retirement")} PRIMARY KEY (${quote("retirement_id")}))${engine}`,
      );
      await queryRunner.query(
        `CREATE INDEX ${constraint("ix_webhook_secret_retirement_due")} ON ${retirement} (${quote("available_at")}, ${quote("retirement_id")})`,
      );
      await queryRunner.query(`ALTER TABLE ${notification} ADD COLUMN ${quote("redacted_at")} ${timestamp} NULL`);
      await normalizeWebhookResponses(queryRunner, webhook, quote);
    }

    async down(queryRunner: QueryRunner) {
      await queryRunner.query(`ALTER TABLE ${notification} DROP COLUMN ${quote("redacted_at")}`);
      await queryRunner.query(`DROP TABLE ${retirement}`);
      await queryRunner.query(`DROP TABLE ${effect}`);
    }
  };
}
