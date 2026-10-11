import { createNotificationSafeFailureMetadata } from "@reserbase/core";
import { createDatabaseFixture } from "@reserbase/testing";
import type { DataSource } from "typeorm";
import { describe, expect, test } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmNotificationRepository,
  createTypeOrmOutboxRepository,
  type DatabaseNamespace,
} from "../src/index.js";
import type { MigrationConstructor } from "../src/migrations/migration-constructor.js";
import { namespaceTableName } from "../src/namespace.js";
import { tenancySchemaObjectName } from "../src/entities/tenancy-schema.js";

type MatrixVariant = "postgres" | "mysql-database" | "mysql-prefix" | "sqlite";

const supported = [
  "postgres",
  "mysql-database",
  "mysql-prefix",
  "sqlite",
] as const;
const requested = process.env.RESERBASE_STAGE5_DIALECT;
if (requested !== undefined && !supported.includes(requested as MatrixVariant)) {
  throw new TypeError(
    "RESERBASE_STAGE5_DIALECT must identify one Stage 5 namespace variant.",
  );
}
const variants: readonly MatrixVariant[] = requested === undefined
  ? supported
  : [requested as MatrixVariant];

function fixtureDialect(variant: MatrixVariant) {
  return variant === "postgres"
    ? "postgres" as const
    : variant === "sqlite" ? "sqlite" as const : "mysql" as const;
}

function namespace(variant: MatrixVariant, namespaceDatabaseName: string) {
  if (variant === "postgres") {
    return createDatabaseNamespace({ dialect: "postgres", schema: "stage_five_notification" });
  }
  if (variant === "mysql-database") {
    return createDatabaseNamespace({ dialect: "mysql", database: namespaceDatabaseName });
  }
  if (variant === "mysql-prefix") {
    return createDatabaseNamespace({ dialect: "mysql", tablePrefix: "s5n_" });
  }
  return createDatabaseNamespace({ dialect: "sqlite", tablePrefix: "s5n_" });
}

function migrationsThroughOrdinal(
  migrations: readonly MigrationConstructor[],
  targetOrdinal: string,
) {
  return migrations.filter((Migration) => {
    const name = new Migration().name ?? "";
    return (/_([0-9]{13})$/u.exec(name)?.[1] ?? name) <= targetOrdinal;
  });
}

async function namespacedTableNames(
  dataSource: DataSource,
  databaseNamespace: DatabaseNamespace,
) {
  if (databaseNamespace.dialect === "postgres") {
    const rows = await dataSource.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = $1 ORDER BY table_name",
      [databaseNamespace.schema],
    ) as Array<{ table_name: string }>;
    return rows.map(({ table_name }) => table_name);
  }
  if (databaseNamespace.dialect === "mysql") {
    const database = databaseNamespace.strategy === "database"
      ? databaseNamespace.database
      : dataSource.options.database;
    const rows = await dataSource.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = ? ORDER BY table_name",
      [database],
    ) as Array<Record<string, unknown>>;
    const prefix = databaseNamespace.strategy === "prefix"
      ? databaseNamespace.tablePrefix
      : "";
    return rows.map((row) => row.table_name ?? row.TABLE_NAME)
      .filter((name): name is string => (
        typeof name === "string" && name.startsWith(prefix)
      ));
  }
  const rows = await dataSource.query(
    "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
  ) as Array<{ name: string }>;
  return rows.map(({ name }) => name)
    .filter((name) => name.startsWith(databaseNamespace.tablePrefix));
}

function qualifiedTableName(
  databaseNamespace: DatabaseNamespace,
  baseTableName: string,
) {
  const delimiter = databaseNamespace.dialect === "mysql" ? "`" : "\"";
  const quote = (value: string) => `${delimiter}${value}${delimiter}`;
  const physical = quote(namespaceTableName(databaseNamespace, baseTableName));
  if (databaseNamespace.strategy === "schema") {
    return `${quote(databaseNamespace.schema)}.${physical}`;
  }
  if (databaseNamespace.strategy === "database") {
    return `${quote(databaseNamespace.database)}.${physical}`;
  }
  return physical;
}

async function pendingIndexColumns(
  dataSource: DataSource,
  databaseNamespace: DatabaseNamespace,
) {
  const indexName = tenancySchemaObjectName(
    databaseNamespace,
    "ix_notification_delivery_pending",
  );
  if (databaseNamespace.dialect === "postgres") {
    const rows = await dataSource.query(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname = $2`,
      [databaseNamespace.schema, indexName],
    ) as Array<{ indexdef: string }>;
    const definition = rows[0]?.indexdef ?? "";
    const match = /\(([^)]+)\)$/u.exec(definition);
    return (match?.[1] ?? "").split(",").map((entry) => (
      entry.trim().replaceAll('"', "")
    ));
  }
  if (databaseNamespace.dialect === "mysql") {
    const rows = await dataSource.query(
      `SHOW INDEX FROM ${qualifiedTableName(databaseNamespace, "notification_delivery")}`,
    ) as Array<Record<string, unknown>>;
    return rows.filter((row) => (row.Key_name ?? row.key_name) === indexName)
      .sort((left, right) => Number(left.Seq_in_index ?? left.seq_in_index)
        - Number(right.Seq_in_index ?? right.seq_in_index))
      .map((row) => String(row.Column_name ?? row.column_name));
  }
  const rows = await dataSource.query(
    `PRAGMA index_info("${indexName.replaceAll('"', '""')}")`,
  ) as Array<{ name: string; seqno: number }>;
  return rows.sort((left, right) => left.seqno - right.seqno)
    .map(({ name }) => name);
}

describe("migration 19 notification persistence", () => {
  test.each<MatrixVariant>(variants)("creates and reverses exactly two tables on %s", async (variant) => {
    const fixture = await createDatabaseFixture(fixtureDialect(variant));
    const databaseNamespace = namespace(variant, fixture.namespaceDatabaseName);
    const configuration = createReserbaseDataSourceConfiguration(databaseNamespace);
    let dataSource: DataSource | undefined;
    try {
      dataSource = fixture.createDataSource({
        ...configuration,
        migrations: migrationsThroughOrdinal(configuration.migrations, "0000000000018"),
      });
      await dataSource.initialize();
      await dataSource.runMigrations();
      const before = await namespacedTableNames(dataSource, databaseNamespace);
      await dataSource.destroy();

      dataSource = fixture.createDataSource({
        ...configuration,
        migrations: migrationsThroughOrdinal(configuration.migrations, "0000000000019"),
      });
      await dataSource.initialize();
      await expect(dataSource.runMigrations()).resolves.toHaveLength(1);
      const after = await namespacedTableNames(dataSource, databaseNamespace);
      expect(after.filter((name) => !before.includes(name))).toEqual([
        namespaceTableName(databaseNamespace, "notification_delivery"),
        namespaceTableName(databaseNamespace, "notification_template"),
      ].sort());

      const queryRunner = dataSource.createQueryRunner();
      try {
        const template = await queryRunner.getTable(
          dataSource.getMetadata("ReserbaseNotificationTemplate").tablePath,
        );
        const delivery = await queryRunner.getTable(
          dataSource.getMetadata("ReserbaseNotificationDelivery").tablePath,
        );
        expect(template?.columns.map(({ name }) => name)).toContain("template_id");
        expect(delivery?.columns.map(({ name }) => name)).toContain("message_id");
        expect(delivery?.foreignKeys).toHaveLength(2);
        expect((delivery?.uniques.length ?? 0) + (delivery?.indices.filter(
          ({ isUnique }) => isUnique,
        ).length ?? 0)).toBe(2);
      } finally {
        await queryRunner.release();
      }
      await expect(pendingIndexColumns(dataSource, databaseNamespace))
        .resolves.toEqual(["state", "event_id", "delivery_id"]);

      await dataSource.undoLastMigration();
      await expect(namespacedTableNames(dataSource, databaseNamespace))
        .resolves.toEqual(before);
    } finally {
      try {
        if (dataSource?.isInitialized) await dataSource.destroy();
      } finally {
        await fixture.dispose();
      }
    }
  }, 60_000);

  test.each<MatrixVariant>(variants)("enforces scoped frozen delivery recovery on %s", async (variant) => {
    const fixture = await createDatabaseFixture(fixtureDialect(variant));
    const databaseNamespace = namespace(variant, fixture.namespaceDatabaseName);
    const configuration = createReserbaseDataSourceConfiguration(databaseNamespace);
    const dataSource = fixture.createDataSource(configuration);
    try {
      await dataSource.initialize();
      await dataSource.runMigrations();
      for (const organizationId of ["organization-a", "organization-b"]) {
        await dataSource.getRepository("ReserbaseOrganization").insert({
          organizationId,
          displayName: organizationId,
          state: "ACTIVE",
        });
      }
      await createTypeOrmOutboxRepository(dataSource).append({
        schemaVersion: 1,
        eventId: "notification-live-event",
        eventType: "booking.created",
        scope: { kind: "ORGANIZATION", organizationId: "organization-a" },
        aggregate: { type: "booking", id: "booking-live" },
        payload: {},
        jobId: "delivery.booking-domain-event",
        attemptLimit: 3,
      });
      const repository = createTypeOrmNotificationRepository(dataSource);
      const deliveryId = "c".repeat(64);
      const planned = {
        deliveryId,
        organizationId: "organization-a",
        eventId: "notification-live-event",
        channel: "SMTP" as const,
        stableRecipientId: "recipient-live",
        address: "recipient@example.test",
        locale: "en",
        templateId: "bundled.booking.created.en",
        templateEventType: "booking.created",
        templateLocale: "en",
        templateRevision: 1,
        rendered: { subject: "Frozen subject", text: "Frozen text", html: null },
        messageId: `<${deliveryId}@delivery.reserbase.invalid>`,
      };
      await expect(repository.preparePlan({
        organizationId: "organization-b",
        eventId: "notification-live-event",
        deliveries: [{ ...planned, organizationId: "organization-b" }],
      })).rejects.toMatchObject({ code: "NOTIFICATION_EVENT_SCOPE_MISMATCH" });
      const [prepared] = await repository.preparePlan({
        organizationId: "organization-a",
        eventId: "notification-live-event",
        deliveries: [planned],
      });
      const identity = {
        organizationId: "organization-a",
        eventId: "notification-live-event",
        deliveryId,
      };
      await repository.beginAttempt(identity);
      await repository.markFailed(
        identity,
        createNotificationSafeFailureMetadata("SMTP_CONNECTION_FAILED"),
      );
      await expect(repository.preparePlan({
        organizationId: "organization-a",
        eventId: "notification-live-event",
        deliveries: [planned],
      })).resolves.toMatchObject([{
        rendered: { subject: "Frozen subject" },
        attemptCount: 1,
        failureCode: "SMTP_CONNECTION_FAILED",
      }]);
      await expect(repository.markDelivered(identity)).resolves.toMatchObject({
        deliveryId: prepared!.deliveryId,
        state: "DELIVERED",
        attemptCount: 1,
        failureCode: null,
      });

      const deliveryTable = qualifiedTableName(databaseNamespace, "notification_delivery");
      await expect(dataSource.query(
        `UPDATE ${deliveryTable} SET state = 'UNKNOWN' WHERE delivery_id = ${databaseNamespace.dialect === "postgres" ? "$1" : "?"}`,
        [deliveryId],
      )).rejects.toThrow();
    } finally {
      try {
        if (dataSource.isInitialized) await dataSource.destroy();
      } finally {
        await fixture.dispose();
      }
    }
  }, 60_000);
});
