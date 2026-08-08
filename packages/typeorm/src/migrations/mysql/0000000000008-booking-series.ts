import {
  localDateIsoWeekday,
  localDateTimeForInstant,
} from "@reserbase/core";
import { TableForeignKey, type MigrationInterface, type QueryRunner } from "typeorm";

import { bookingOccurrenceOverrideBaseTableName } from "../../entities/booking-occurrence-override.js";
import {
  bookingSeriesBaseTableName,
  bookingSeriesEntityName,
  type BookingSeriesRecord,
} from "../../entities/booking-series.js";
import {
  bookingBaseTableName,
  bookingEntityName,
  type BookingRecord,
} from "../../entities/booking.js";
import { organizationBaseTableName } from "../../entities/organization.js";
import { principalBaseTableName } from "../../entities/principal.js";
import { scopeNodeBaseTableName } from "../../entities/scope-node.js";
import { serviceOfferingBaseTableName } from "../../entities/service-offering.js";
import { tenancySchemaObjectName } from "../../entities/tenancy-schema.js";
import { databaseNamespaceFingerprint } from "../../namespace-fingerprint.js";
import { namespaceTableName, type DatabaseNamespace } from "../../namespace.js";
import type { MigrationConstructor } from "../migration-constructor.js";
import { assertStableDatabaseNamespace, compatibilityMigrationName } from "../namespace-guard.js";

type MysqlNamespace = Extract<DatabaseNamespace, { dialect: "mysql" }>;

async function backfillLegacyBookingSeries(queryRunner: QueryRunner) {
  const bookings = await queryRunner.manager.getRepository(bookingEntityName)
    .createQueryBuilder("booking")
    .where("booking.bookingSeriesId IS NOT NULL")
    .orderBy("booking.organizationId", "ASC")
    .addOrderBy("booking.bookingSeriesId", "ASC")
    .addOrderBy("booking.startAt", "ASC")
    .addOrderBy("booking.bookingId", "ASC")
    .getMany() as BookingRecord[];
  const groups = new Map<string, BookingRecord[]>();
  for (const booking of bookings) {
    if (booking.bookingSeriesId === null) {
      continue;
    }
    const key = JSON.stringify([
      booking.organizationId,
      booking.bookingSeriesId,
    ]);
    groups.set(key, [...(groups.get(key) ?? []), booking]);
  }
  const records: BookingSeriesRecord[] = [];
  for (const rows of groups.values()) {
    const first = rows[0];
    const last = rows.at(-1);
    if (first === undefined || last === undefined || first.bookingSeriesId === null) {
      continue;
    }
    if (rows.some((row) => (
      row.bookingSeriesId !== first.bookingSeriesId
      || row.serviceOfferingId !== first.serviceOfferingId
      || row.scopeNodeId !== first.scopeNodeId
      || row.createdByPrincipalId !== first.createdByPrincipalId
      || row.timeZone !== first.timeZone
    ))) {
      throw new TypeError("Legacy booking series members are inconsistent.");
    }
    const durationMinutes = (
      first.endAt.getTime() - first.startAt.getTime()
    ) / 60_000;
    if (!Number.isSafeInteger(durationMinutes) || durationMinutes <= 0) {
      throw new TypeError("Legacy booking series duration is invalid.");
    }
    const local = localDateTimeForInstant({
      instant: first.startAt.toISOString(),
      timeZone: first.timeZone,
    });
    records.push({
      organizationId: first.organizationId,
      bookingSeriesId: first.bookingSeriesId,
      serviceOfferingId: first.serviceOfferingId,
      scopeNodeId: first.scopeNodeId,
      createdByPrincipalId: first.createdByPrincipalId,
      firstRecurrenceId: first.recurrenceId ?? `legacy/${first.bookingId}`,
      lastRecurrenceId: last.recurrenceId ?? `legacy/${last.bookingId}`,
      firstLocalDate: local.localDate,
      localStartTime: local.localTime,
      durationMinutes,
      timeZone: first.timeZone,
      recurrenceRule: JSON.stringify({
        frequency: "WEEKLY",
        intervalWeeks: 1,
        byWeekday: [localDateIsoWeekday(local.localDate)],
        boundary: { kind: "COUNT", count: rows.length },
        legacyMaterialized: true,
      }),
      limitsSnapshot: JSON.stringify({
        maxOccurrences: Math.max(366, rows.length),
        maxMonths: 24,
      }),
      exclusions: "[]",
      createdAt: new Date(Math.min(...rows.map(({ createdAt }) => (
        createdAt.getTime()
      )))),
      updatedAt: new Date(Math.max(...rows.map(({ updatedAt }) => (
        updatedAt.getTime()
      )))),
    });
  }
  if (records.length > 0) {
    await queryRunner.manager.getRepository(bookingSeriesEntityName).insert(
      records,
    );
  }
}

export function mysqlBookingSeriesMigrationName(namespace: MysqlNamespace) {
  return "ReserbaseBookingSeries_"
    + databaseNamespaceFingerprint(namespace)
    + "_0000000000008";
}

export function createMysqlBookingSeriesMigration(
  namespace: MysqlNamespace,
): MigrationConstructor {
  const bare = (baseName: string) => namespaceTableName(namespace, baseName);
  const path = (baseName: string) => namespace.strategy === "database"
    ? `${namespace.database}.${bare(baseName)}`
    : bare(baseName);
  const table = (baseName: string) => namespace.strategy === "database"
    ? `\`${namespace.database}\`.\`${bare(baseName)}\``
    : `\`${bare(baseName)}\``;
  const series = table(bookingSeriesBaseTableName);
  const override = table(bookingOccurrenceOverrideBaseTableName);
  const booking = table(bookingBaseTableName);
  const constraint = (token: string) => (
    `CONSTRAINT \`${tenancySchemaObjectName(namespace, token)}\` `
  );
  const bookingForeignKeyName = tenancySchemaObjectName(
    namespace,
    "fk_booking_series",
  );
  const bookingIndexName = tenancySchemaObjectName(
    namespace,
    "ix_booking_series_recurrence",
  );
  const migrationName = mysqlBookingSeriesMigrationName(namespace);

  return class BookingSeries0000000000008 implements MigrationInterface {
    readonly name = migrationName;

    async up(queryRunner: QueryRunner) {
      await assertStableDatabaseNamespace(
        queryRunner,
        compatibilityMigrationName(namespace),
      );
      await queryRunner.query(
        `CREATE TABLE ${series} (`
          + `\`organization_id\` varchar(64) NOT NULL, `
          + `\`booking_series_id\` varchar(64) NOT NULL, `
          + `\`service_offering_id\` varchar(64) NOT NULL, `
          + `\`scope_node_id\` varchar(64) NOT NULL, `
          + `\`created_by_principal_id\` varchar(64) NOT NULL, `
          + `\`first_recurrence_id\` varchar(255) NOT NULL, `
          + `\`last_recurrence_id\` varchar(255) NOT NULL, `
          + `\`first_local_date\` varchar(10) NOT NULL, `
          + `\`local_start_time\` varchar(5) NOT NULL, `
          + `\`duration_minutes\` decimal(46,30) NOT NULL, `
          + `\`time_zone\` varchar(255) NOT NULL, `
          + `\`recurrence_rule\` text NOT NULL, `
          + `\`limits_snapshot\` text NOT NULL, `
          + `\`exclusions\` text NOT NULL, `
          + `\`created_at\` datetime(3) NOT NULL, `
          + `\`updated_at\` datetime(3) NOT NULL, `
          + `PRIMARY KEY (\`organization_id\`, \`booking_series_id\`), `
          + `${constraint("fk_series_org")}FOREIGN KEY (\`organization_id\`) `
          + `REFERENCES ${table(organizationBaseTableName)} `
          + `(\`organization_id\`) ON DELETE CASCADE, `
          + `${constraint("fk_series_offering")}FOREIGN KEY (`
          + `\`organization_id\`, \`service_offering_id\`) REFERENCES `
          + `${table(serviceOfferingBaseTableName)} (`
          + `\`organization_id\`, \`service_offering_id\`), `
          + `${constraint("fk_series_scope")}FOREIGN KEY (`
          + `\`organization_id\`, \`scope_node_id\`) REFERENCES `
          + `${table(scopeNodeBaseTableName)} (`
          + `\`organization_id\`, \`scope_node_id\`), `
          + `${constraint("fk_series_creator")}FOREIGN KEY (`
          + `\`created_by_principal_id\`) REFERENCES `
          + `${table(principalBaseTableName)} (\`principal_id\`), `
          + `${constraint("ck_series_duration")}CHECK (`
          + `\`duration_minutes\` = FLOOR(\`duration_minutes\`) AND `
          + `\`duration_minutes\` BETWEEN 1 AND 9007199254740991)`
          + `) ENGINE=InnoDB`,
      );
      await queryRunner.query(
        `CREATE INDEX \`${tenancySchemaObjectName(namespace, "ix_series_offering")}\` `
          + `ON ${series} (\`organization_id\`, \`service_offering_id\`, `
          + `\`booking_series_id\`)`,
      );
      await queryRunner.query(
        `CREATE TABLE ${override} (`
          + `\`organization_id\` varchar(64) NOT NULL, `
          + `\`override_id\` varchar(64) NOT NULL, `
          + `\`booking_series_id\` varchar(64) NOT NULL, `
          + `\`recurrence_id\` varchar(255) NOT NULL, `
          + `\`kind\` varchar(16) NOT NULL, `
          + `\`replacement_start_at\` datetime(3), `
          + `\`replacement_end_at\` datetime(3), `
          + `\`created_at\` datetime(3) NOT NULL, `
          + `PRIMARY KEY (\`organization_id\`, \`override_id\`), `
          + `${constraint("fk_series_override_org")}FOREIGN KEY (`
          + `\`organization_id\`) REFERENCES `
          + `${table(organizationBaseTableName)} (\`organization_id\`) `
          + `ON DELETE CASCADE, `
          + `${constraint("fk_series_override_series")}FOREIGN KEY (`
          + `\`organization_id\`, \`booking_series_id\`) REFERENCES `
          + `${series} (\`organization_id\`, \`booking_series_id\`) `
          + `ON DELETE CASCADE, `
          + `${constraint("ck_series_override_kind")}CHECK (`
          + `\`kind\` IN ('EXCLUSION', 'REPLACEMENT')), `
          + `${constraint("ck_series_override_value")}CHECK ((`
          + `\`kind\` = 'EXCLUSION' AND \`replacement_start_at\` IS NULL `
          + `AND \`replacement_end_at\` IS NULL) OR (`
          + `\`kind\` = 'REPLACEMENT' AND \`replacement_start_at\` IS NOT NULL `
          + `AND \`replacement_end_at\` IS NOT NULL `
          + `AND \`replacement_start_at\` < \`replacement_end_at\`)), `
          + `${constraint("uq_series_override_recurrence")}UNIQUE (`
          + `\`organization_id\`, \`booking_series_id\`, \`recurrence_id\`)`
          + `) ENGINE=InnoDB`,
      );
      await queryRunner.query(
        `CREATE INDEX \`${bookingIndexName}\` ON ${booking} (`
          + `\`organization_id\`, \`booking_series_id\`, \`recurrence_id\`)`,
      );
      await backfillLegacyBookingSeries(queryRunner);
      await queryRunner.createForeignKey(
        path(bookingBaseTableName),
        new TableForeignKey({
          name: bookingForeignKeyName,
          columnNames: ["organization_id", "booking_series_id"],
          referencedTableName: path(bookingSeriesBaseTableName),
          referencedColumnNames: ["organization_id", "booking_series_id"],
        }),
      );
    }

    async down(queryRunner: QueryRunner) {
      await queryRunner.dropForeignKey(
        path(bookingBaseTableName),
        bookingForeignKeyName,
      );
      await queryRunner.query(`DROP INDEX \`${bookingIndexName}\` ON ${booking}`);
      await queryRunner.query(`DROP TABLE ${override}`);
      await queryRunner.query(`DROP TABLE ${series}`);
    }
  };
}
