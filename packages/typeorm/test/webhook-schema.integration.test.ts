import {
  createOrganizationOperationScope,
  createWebhookFailureMetadata,
  requireOrganizationContext,
} from "@reserbase/core";
import { createDatabaseFixture } from "@reserbase/testing";
import type { DataSource } from "typeorm";
import { describe, expect, test } from "vitest";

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
