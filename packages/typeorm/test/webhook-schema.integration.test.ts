import {
  createOrganizationOperationScope,
  createWebhookFailureMetadata,
  requireOrganizationContext,
} from "@reserbase/core";
import { createDatabaseFixture } from "@reserbase/testing";
import type { DataSource } from "typeorm";
import { describe, expect, test, vi } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmOutboxRepository,
  createTypeOrmWebhookRepository,
  type DatabaseNamespace,
} from "../src/index.js";
import type { MigrationConstructor } from "../src/migrations/migration-constructor.js";
import { namespaceTableName } from "../src/namespace.js";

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
    return createDatabaseNamespace({ dialect: "postgres", schema: "stage_five_webhook" });
  }
  if (variant === "mysql-database") {
    return createDatabaseNamespace({ dialect: "mysql", database: namespaceDatabaseName });
  }
  if (variant === "mysql-prefix") {
    return createDatabaseNamespace({ dialect: "mysql", tablePrefix: "s5w_" });
  }
  return createDatabaseNamespace({ dialect: "sqlite", tablePrefix: "s5w_" });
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

function scope(organizationId: string) {
  return createOrganizationOperationScope(requireOrganizationContext({
    principal: { kind: "principal", principalId: `principal-${organizationId}` },
    organizationId,
    locale: "en",
    timeZone: "UTC",
    permissions: [],
    requestId: `request-${organizationId}`,
  }));
}

describe("migration 20 webhook persistence", () => {
  test.each<MatrixVariant>(variants)(
    "creates and reverses exactly two tables on %s",
    async (variant) => {
      const fixture = await createDatabaseFixture(fixtureDialect(variant));
      const databaseNamespace = namespace(variant, fixture.namespaceDatabaseName);
      const configuration = createReserbaseDataSourceConfiguration(databaseNamespace);
      let dataSource: DataSource | undefined;
      try {
        dataSource = fixture.createDataSource({
          ...configuration,
          migrations: migrationsThroughOrdinal(configuration.migrations, "0000000000019"),
        });
        await dataSource.initialize();
        await dataSource.runMigrations();
        const before = await namespacedTableNames(dataSource, databaseNamespace);
        await dataSource.destroy();

        dataSource = fixture.createDataSource({
          ...configuration,
          migrations: migrationsThroughOrdinal(configuration.migrations, "0000000000020"),
        });
        await dataSource.initialize();
        await expect(dataSource.runMigrations()).resolves.toHaveLength(1);
        const after = await namespacedTableNames(dataSource, databaseNamespace);
        expect(after.filter((name) => !before.includes(name))).toEqual([
          namespaceTableName(databaseNamespace, "webhook_delivery"),
          namespaceTableName(databaseNamespace, "webhook_subscription"),
        ].sort());

        const queryRunner = dataSource.createQueryRunner();
        try {
          const subscription = await queryRunner.getTable(
            dataSource.getMetadata("ReserbaseWebhookSubscription").tablePath,
          );
          const delivery = await queryRunner.getTable(
            dataSource.getMetadata("ReserbaseWebhookDelivery").tablePath,
          );
          expect(subscription?.columns.map(({ name }) => name)).toContain(
            "current_secret_reference",
          );
          expect(subscription?.columns.map(({ name }) => name)).not.toContain("secret");
          expect(delivery?.columns.map(({ name }) => name)).toContain("endpoint_url");
          expect(delivery?.foreignKeys).toHaveLength(3);
          expect((delivery?.uniques.length ?? 0) + (delivery?.indices.filter(
            ({ isUnique }) => isUnique,
          ).length ?? 0)).toBe(1);
        } finally {
          await queryRunner.release();
        }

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
    },
    60_000,
  );

  test.each<MatrixVariant>(variants)(
    "keeps scoped delivery identity across cutover and retains bounded metadata on %s",
    async (variant) => {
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
        const outbox = await createTypeOrmOutboxRepository(dataSource).append({
          schemaVersion: 1,
          eventId: "webhook-live-event",
          eventType: "booking.created",
          scope: { kind: "ORGANIZATION", organizationId: "organization-a" },
          aggregate: { type: "booking", id: "booking-live" },
          payload: {},
          jobId: "delivery.booking-domain-event",
          attemptLimit: 3,
        });
        const repository = createTypeOrmWebhookRepository(dataSource);
        await repository.create(scope("organization-a"), {
          subscriptionId: "subscription-live",
          endpointUrl: "https://hooks.example.test/original",
          eventTypes: ["booking.created"],
          currentSecret: {
            reference: "external-reference-v1",
            keyId: "key-v1",
            version: 1,
          },
        });
        const deliveryId = "d".repeat(64);
        const planned = {
          deliveryId,
          organizationId: "organization-a",
          eventId: "webhook-live-event",
          subscriptionId: "subscription-live",
          endpointUrl: "https://hooks.example.test/original",
          eventType: "booking.created",
          eventCreatedAt: outbox.occurredAt,
        };
        await expect(repository.prepare({
          ...planned,
          organizationId: "organization-b",
        })).rejects.toMatchObject({ code: "WEBHOOK_EVENT_SCOPE_MISMATCH" });
        await expect(repository.prepare(planned)).resolves.toMatchObject(planned);
        await repository.update(scope("organization-a"), {
          subscriptionId: "subscription-live",
          endpointUrl: "https://hooks.example.test/changed",
          eventTypes: ["booking.created"],
        });
        await expect(repository.prepare({
          ...planned,
          endpointUrl: "https://hooks.example.test/changed",
        })).rejects.toMatchObject({ code: "WEBHOOK_DELIVERY_CONFLICT" });
        const identity = {
          deliveryId,
          organizationId: "organization-a",
          eventId: "webhook-live-event",
          subscriptionId: "subscription-live",
        };
        const currentDestination = "https://hooks.example.test/changed";
        const retry = {
          ...identity,
          endpointUrl: currentDestination,
          eventType: planned.eventType,
          eventCreatedAt: planned.eventCreatedAt,
          attemptCount: 1,
        };
        await expect(repository.beginAttempt(identity)).resolves.toMatchObject(retry);
        await expect(repository.markFailed(
          identity,
          createWebhookFailureMetadata("WEBHOOK_RESPONSE_RETRYABLE"),
          {
            responseStatus: 503,
            responseContentType: "Text/Plain; Charset=UTF-8",
            responseBytes: 65_536,
            durationMilliseconds: 60_000,
          },
        )).resolves.toMatchObject({
          ...retry,
          responseStatus: 503,
          responseContentType: "text/plain",
          responseBytes: 65_536,
          durationMilliseconds: 60_000,
          failureCode: "WEBHOOK_RESPONSE_RETRYABLE",
        });

        const subscriptionTable = qualifiedTableName(
          databaseNamespace,
          "webhook_subscription",
        );
        const raw = JSON.stringify(await dataSource.query(
          `SELECT * FROM ${subscriptionTable}`,
        ));
        expect(raw).toContain("external-reference-v1");
        expect(raw).not.toContain("whsec_");
        const deliveryTable = qualifiedTableName(databaseNamespace, "webhook_delivery");
        const parameter = databaseNamespace.dialect === "postgres" ? "$1" : "?";
        await expect(dataSource.query(
          `UPDATE ${deliveryTable} SET response_status = 600 WHERE delivery_id = ${parameter}`,
          [deliveryId],
        )).rejects.toThrow();
      } finally {
        try {
          if (dataSource.isInitialized) await dataSource.destroy();
        } finally {
          await fixture.dispose();
        }
      }
    },
    60_000,
  );
});

for (const variant of variants.filter((variant) => variant === "mysql-database" || variant === "mysql-prefix")) {
  test(
    `migration 26 upgrades ${variant} after a default collation change and a partial backfill`,
    async () => {
      const fixture = await createDatabaseFixture("mysql");
      const databaseNamespace = namespace(variant, fixture.namespaceDatabaseName);
      const database = variant === "mysql-database" ? fixture.namespaceDatabaseName : fixture.databaseName;
      const configuration = createReserbaseDataSourceConfiguration(databaseNamespace);
      const oldConfiguration = {
        ...configuration,
        migrations: migrationsThroughOrdinal(configuration.migrations, "0000000000025"),
      };
      const table = (name: string) => qualifiedTableName(databaseNamespace, name);
      const outbox = table("outbox_record");
      const effect = table("booking_delivery_effect");
      const retirement = table("webhook_secret_retirement");
      const notification = table("notification_delivery");
      const webhook = table("webhook_delivery");
      let source = fixture.createDataSource(oldConfiguration);
      try {
        await source.initialize();
        await source.query(`ALTER DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
        const applied = await source.runMigrations();
        expect(applied.at(-1)?.timestamp).toBe(25);
        const organizationId = "migration-26-organization";
        const subscriptionId = "migration-26-subscription";
        const endpointUrl = "https://hooks.example.test/migration";
        const now = new Date("2026-12-12T00:00:00.000Z");
        const ids = Array.from({ length: 101 }, (_, index) => (index + 1).toString(16).padStart(64, "0"));
        await source.getRepository("ReserbaseOrganization").insert({ organizationId, displayName: organizationId, state: "ACTIVE" });
        await createTypeOrmWebhookRepository(source).create(scope(organizationId), {
          subscriptionId, endpointUrl, eventTypes: ["booking.created"],
          currentSecret: { reference: "external-reference", keyId: "fixture-key", version: 1 },
        });
        await source.getRepository("ReserbaseOutboxRecord").insert(ids.map((eventId) => ({
          eventId, organizationId, schemaVersion: 1, eventType: "booking.created", scopeKind: "ORGANIZATION",
          aggregateType: "booking", aggregateId: "fixture-booking", payload: "{}", jobId: "delivery.booking-domain-event",
          state: "AVAILABLE", occurredAt: now, createdAt: now, availableAt: now,
          attemptLimit: 3, attemptCount: 0, cycleAttemptCount: 0,
        })));
        await source.getRepository("ReserbaseWebhookDelivery").insert(ids.map((deliveryId, index) => ({
          deliveryId, eventId: deliveryId, organizationId, subscriptionId, endpointUrl,
          eventType: "booking.created", eventCreatedAt: now, createdAt: now, updatedAt: now,
          state: "PENDING", attemptCount: 1, responseStatus: 503, responseBytes: 0, durationMilliseconds: 1,
          responseContentType: index === 100 ? "invalid media type" : "Text/Plain; Charset=UTF-8",
        })));
        await source.query(`CREATE TABLE host_delivery_link (event_id varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci PRIMARY KEY,
          FOREIGN KEY (event_id) REFERENCES ${outbox} (event_id)) ENGINE=InnoDB`);
        await source.query("INSERT INTO host_delivery_link (event_id) VALUES (?)", [ids[0]]);
        const hostDefinition = await source.query("SHOW CREATE TABLE host_delivery_link");
        const parentDefinition = await source.query(`SHOW CREATE TABLE ${outbox}`);
        await source.query(`ALTER DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin`);
        await source.destroy();

        source = fixture.createDataSource(configuration);
        await source.initialize();
        const createRunner = source.createQueryRunner.bind(source);
        let batches = 0;
        const interruption = vi.spyOn(source, "createQueryRunner").mockImplementation((mode) => {
          const runner = createRunner(mode);
          const query = runner.query.bind(runner);
          vi.spyOn(runner, "query").mockImplementation(async (sql, parameters, structuredResult?: boolean) => {
            if (sql.startsWith(`UPDATE ${webhook} `) && ++batches === 2) throw new Error("Fixture backfill interrupted");
            return structuredResult ? query(sql, parameters, true) : query(sql, parameters);
          });
          return runner;
        });
        try {
          await expect(source.runMigrations()).rejects.toThrow("Fixture backfill interrupted");
        } finally {
          interruption.mockRestore();
        }
        await expect(source.query("SELECT name FROM migrations ORDER BY id DESC LIMIT 1"))
          .resolves.toEqual([{ name: applied.at(-1)?.name }]);
        await expect(source.query(`SELECT response_content_type AS mediaType FROM ${webhook} ORDER BY delivery_id`))
          .resolves.toEqual([...Array.from({ length: 100 }, () => ({ mediaType: "text/plain" })), { mediaType: "invalid media type" }]);

        // Reconcile only empty migration-26 objects while application writers are stopped.
        await expect(source.query(`SELECT event_id FROM ${effect}`)).resolves.toEqual([]);
        await expect(source.query(`SELECT retirement_id FROM ${retirement}`)).resolves.toEqual([]);
        await expect(source.query(`SELECT redacted_at FROM ${notification} WHERE redacted_at IS NOT NULL`)).resolves.toEqual([]);
        await source.query(`ALTER TABLE ${notification} DROP COLUMN redacted_at`);
        await source.query(`DROP TABLE ${retirement}`);
        await source.query(`DROP TABLE ${effect}`);
        await expect(source.runMigrations()).resolves.toHaveLength(1);
        await expect(source.runMigrations()).resolves.toHaveLength(0);
        await expect(source.query(`SELECT response_content_type AS mediaType FROM ${webhook} ORDER BY delivery_id`))
          .resolves.toEqual([...Array.from({ length: 100 }, () => ({ mediaType: "text/plain" })), { mediaType: null }]);
        await expect(source.query("SHOW CREATE TABLE host_delivery_link")).resolves.toEqual(hostDefinition);
        await expect(source.query("SELECT event_id FROM host_delivery_link")).resolves.toEqual([{ event_id: ids[0] }]);
        await expect(source.query(`SHOW CREATE TABLE ${outbox}`)).resolves.toEqual(parentDefinition);
        await expect(source.query(`SELECT COLLATION_NAME AS collation FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = 'event_id'`, [
          database, namespaceTableName(databaseNamespace, "booking_delivery_effect"),
        ])).resolves.toEqual([{ collation: "utf8mb4_0900_ai_ci" }]);
        await source.query(`INSERT INTO ${effect} (event_id, effect_id) VALUES (?, 'fixture-effect')`, [ids[1]]);
        await source.query(`DELETE FROM ${outbox} WHERE event_id = ?`, [ids[1]]);
        await expect(source.query(`SELECT event_id FROM ${effect}`)).resolves.toEqual([]);
      } finally {
        try {
          if (source.isInitialized) {
            await source.query("DROP TABLE IF EXISTS host_delivery_link");
          }
        } finally {
          try {
            if (source.isInitialized) await source.destroy();
          } finally {
            await fixture.dispose();
          }
        }
      }
    },
    60_000,
  );
}
