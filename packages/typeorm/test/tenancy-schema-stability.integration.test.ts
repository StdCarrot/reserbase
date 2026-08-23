import type { DataSource, EntityMetadata } from "typeorm";
import { describe, expect, test } from "vitest";

import {
  createDatabaseFixture,
  type DatabaseFixtureDialect,
} from "../../testing/src/index.js";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  type DatabaseNamespace,
} from "../src/index.js";
import { namespaceTableName } from "../src/namespace.js";

const dialects = ["postgres", "mysql", "sqlite"] as const;
const allowedProtocolEntityNames = [
  "ReserbaseProtocolProtectionGuard",
  "ReserbaseProtocolRecord",
] as const;
const stageOneEntityNames = [
  "ReserbaseOrganization",
  "ReserbasePrincipal",
  "ReserbasePrincipalSystemRole",
  "ReserbaseScopeNode",
  "ReserbaseScopeAncestry",
  "ReserbaseMembership",
  "ReserbaseMembershipScopeAssignment",
  "ReserbaseResource",
  "ReserbaseResourceScopeAssignment",
  "ReserbaseResourcePool",
  "ReserbaseResourcePoolMembership",
  "ReserbaseService",
  "ReserbaseServiceOffering",
  "ReserbasePolicyAssignment",
] as const;
const systemOperationEntityNames = [
  "ReserbaseSystemAuditEntry",
  "ReserbaseSystemIdempotencyRecord",
] as const;

type SchemaLog = Readonly<{
  upQueries: readonly Readonly<{ query: string }>[];
  downQueries: readonly Readonly<{ query: string }>[];
}>;

function namespaceFor(dialect: DatabaseFixtureDialect): DatabaseNamespace {
  if (dialect === "postgres") {
    return createDatabaseNamespace({
      dialect: "postgres",
      schema: "reservation_core",
    });
  }
  if (dialect === "mysql") {
    return createDatabaseNamespace({ dialect: "mysql", tablePrefix: "rb_" });
  }
  return createDatabaseNamespace({ dialect: "sqlite", tablePrefix: "rb_" });
}

function entityTableMarkers(
  dataSource: DataSource,
  entityNames: readonly string[],
) {
  return new Set(entityNames.flatMap((entityName) => {
    const metadata = dataSource.getMetadata(entityName);
    return [metadata.tableName, `temporary_${metadata.tableName}`];
  }));
}

function droppedIndexName(query: string) {
  const match = /^DROP INDEX\s+(?:(?:"[^"]+"|`[^`]+`)\.)?(?:"([^"]+)"|`([^`]+)`)/i
    .exec(query);
  return match?.[1] ?? match?.[2];
}

function quotedIdentifiers(query: string) {
  return [...query.matchAll(/"([^"]+)"|`([^`]+)`/g)]
    .map((match) => match[1] ?? match[2])
    .filter((identifier): identifier is string => identifier !== undefined);
}

function unexpectedSchemaBuilderQueries(
  dataSource: DataSource,
  schemaLog: SchemaLog,
) {
  const protocolTables = entityTableMarkers(
    dataSource,
    allowedProtocolEntityNames,
  );
  const ownedTables = entityTableMarkers(dataSource, [
    ...stageOneEntityNames,
    ...systemOperationEntityNames,
  ]);
  const tableOwnership = (query: string) => {
    const identifiers = quotedIdentifiers(query);
    if (identifiers.some((identifier) => ownedTables.has(identifier))) {
      return "owned";
    }
    if (identifiers.some((identifier) => protocolTables.has(identifier))) {
      return "protocol";
    }
    return "unknown";
  };

  return schemaLog.upQueries
    .map(({ query }) => query)
    .filter((query) => {
      const ownership = tableOwnership(query);
      if (ownership === "owned") {
        return true;
      }
      if (ownership === "protocol") {
        return false;
      }
      const indexName = droppedIndexName(query);
      return indexName === undefined
        || !schemaLog.downQueries.some(({ query: reverseQuery }) =>
          tableOwnership(reverseQuery) === "protocol"
          && quotedIdentifiers(reverseQuery).includes(indexName)
        );
    });
}

function quotedTablePath(
  dialect: DatabaseFixtureDialect,
  metadata: EntityMetadata,
) {
  if (dialect === "postgres") {
    return `"${metadata.schema}"."${metadata.tableName}"`;
  }
  if (dialect === "mysql") {
    return metadata.database === undefined
      ? `\`${metadata.tableName}\``
      : `\`${metadata.database}\`.\`${metadata.tableName}\``;
  }
  return `"${metadata.tableName}"`;
}

function resourceInsert(
  dataSource: DataSource,
  dialect: DatabaseFixtureDialect,
  resourceId: string,
  capacityState: "UNLIMITED" | "VALUE",
  capacityValue: number | null,
  ownerKind: "ORGANIZATION" | "PRINCIPAL" = "ORGANIZATION",
  ownerPrincipalId: string | null = null,
) {
  const tablePath = quotedTablePath(
    dialect,
    dataSource.getMetadata("ReserbaseResource"),
  );
  const values = [
    "organization",
    resourceId,
    "scope",
    resourceId,
    capacityState,
    capacityValue,
    ownerKind,
    ownerPrincipalId,
    "ACTIVE",
  ];
  const placeholders = dialect === "postgres"
    ? values.map((_, index) => `$${index + 1}`).join(", ")
    : values.map(() => "?").join(", ");
  const quote = (columnName: string) => dialect === "mysql"
    ? `\`${columnName}\``
    : `"${columnName}"`;
  return dataSource.query(
    `INSERT INTO ${tablePath} (`
      + [
          "organization_id",
          "resource_id",
          "primary_scope_node_id",
          "display_name",
          "capacity_state",
          "capacity_value",
          "owner_kind",
          "owner_principal_id",
          "state",
        ].map(quote).join(", ")
      + `) VALUES (${placeholders})`,
    values,
  );
}

async function seedScope(dataSource: DataSource) {
  await dataSource.getRepository("ReserbaseOrganization").insert({
    organizationId: "organization",
    displayName: "Organization",
    state: "ACTIVE",
  });
  await dataSource.getRepository("ReserbaseScopeNode").insert({
    organizationId: "organization",
    scopeNodeId: "scope",
    displayName: "Scope",
    kind: "LOCATION",
    parentScopeNodeId: null,
    state: "ACTIVE",
  });
  await dataSource.getRepository("ReserbasePrincipal").insert({
    principalId: "principal",
    kind: "principal",
  });
  await dataSource.getRepository("ReserbaseService").insert({
    organizationId: "organization",
    serviceId: "service",
    displayName: "Service",
    state: "ACTIVE",
  });
}

describe("tenancy schema stability", () => {
  test.each(dialects)(
    "has no protected schema-builder changes after %s migrations",
    async (dialect) => {
      const fixture = await createDatabaseFixture(dialect);
      const namespace = namespaceFor(dialect);
      let dataSource: DataSource | undefined;

      try {
        dataSource = fixture.createDataSource(
          createReserbaseDataSourceConfiguration(namespace),
        );
        await dataSource.initialize();
        await dataSource.runMigrations();

        const schemaLog = await dataSource.driver.createSchemaBuilder().log();
        const unexpectedQueries = unexpectedSchemaBuilderQueries(
          dataSource,
          schemaLog,
        );

        expect(unexpectedQueries).toEqual([]);
      } finally {
        try {
          if (dataSource?.isInitialized) {
            await dataSource.destroy();
          }
        } finally {
          await fixture.dispose();
        }
      }
    },
    30_000,
  );

  test("detects a Stage 1 orphan index when DROP INDEX omits the table", async () => {
    const fixture = await createDatabaseFixture("sqlite");
    const namespace = namespaceFor("sqlite");
    let dataSource: DataSource | undefined;

    try {
      dataSource = fixture.createDataSource(
        createReserbaseDataSourceConfiguration(namespace),
      );
      await dataSource.initialize();
      await dataSource.runMigrations();
      const orphanIndexNames = [
        "orphan_stage_one_ix",
        "orphan_protocol_record_stage_one_ix",
      ];
      for (const indexName of orphanIndexNames) {
        await dataSource.query(
          `CREATE INDEX "${indexName}" ON "${namespaceTableName(
            namespace,
            "resource",
          )}" ("display_name")`,
        );
      }

      const schemaLog = await dataSource.driver.createSchemaBuilder().log();
      const schemaQueries = schemaLog.upQueries.map(({ query }) => query);
      const unexpectedQueries = unexpectedSchemaBuilderQueries(
        dataSource,
        schemaLog,
      );

      for (const indexName of orphanIndexNames) {
        const orphanDrop = `DROP INDEX "${indexName}"`;
        expect(schemaQueries).toContain(orphanDrop);
        expect(unexpectedQueries).toContain(orphanDrop);
      }
    } finally {
      try {
        if (dataSource?.isInitialized) {
          await dataSource.destroy();
        }
      } finally {
        await fixture.dispose();
      }
    }
  });

  test("does not let a protocol index name hide a MySQL Stage 1 index", async () => {
    const fixture = await createDatabaseFixture("mysql");
    const namespace = namespaceFor("mysql");
    let dataSource: DataSource | undefined;

    try {
      dataSource = fixture.createDataSource(
        createReserbaseDataSourceConfiguration(namespace),
      );
      await dataSource.initialize();
      await dataSource.runMigrations();
      const protocolIndexName = dataSource
        .getMetadata("ReserbaseProtocolRecord")
        .indices[0]!.name;
      const resourceTableName = namespaceTableName(namespace, "resource");
      await dataSource.query(
        `CREATE INDEX \`${protocolIndexName}\` ON \`${resourceTableName}\` `
          + `(\`display_name\`)`,
      );

      const schemaLog = await dataSource.driver.createSchemaBuilder().log();
      const orphanDrop = `DROP INDEX \`${protocolIndexName}\` `
        + `ON \`${resourceTableName}\``;

      expect(schemaLog.upQueries.map(({ query }) => query)).toContain(orphanDrop);
      expect(unexpectedSchemaBuilderQueries(dataSource, schemaLog))
        .toContain(orphanDrop);
    } finally {
      try {
        if (dataSource?.isInitialized) {
          await dataSource.destroy();
        }
      } finally {
        await fixture.dispose();
      }
    }
  }, 30_000);

  test.each(dialects)(
    "preserves the positive safe-integer capacity domain on %s",
    async (dialect) => {
      const fixture = await createDatabaseFixture(dialect);
      let dataSource: DataSource | undefined;

      try {
        dataSource = fixture.createDataSource(
          createReserbaseDataSourceConfiguration(namespaceFor(dialect)),
        );
        await dataSource.initialize();
        await dataSource.runMigrations();
        await seedScope(dataSource);

        await expect(resourceInsert(
          dataSource,
          dialect,
          "fractional-capacity",
          "VALUE",
          1.5,
        )).rejects.toThrow();
        await expect(resourceInsert(
          dataSource,
          dialect,
          "maximum-capacity",
          "VALUE",
          Number.MAX_SAFE_INTEGER,
        )).resolves.toBeDefined();
        await expect(resourceInsert(
          dataSource,
          dialect,
          "organization-owner-with-principal",
          "VALUE",
          1,
          "ORGANIZATION",
          "principal",
        )).rejects.toThrow();
        await expect(resourceInsert(
          dataSource,
          dialect,
          "principal-owner-without-principal",
          "VALUE",
          1,
          "PRINCIPAL",
          null,
        )).rejects.toThrow();
        await expect(resourceInsert(
          dataSource,
          dialect,
          "principal-owner",
          "VALUE",
          1,
          "PRINCIPAL",
          "principal",
        )).resolves.toBeDefined();

        const offerings = dataSource.getRepository("ReserbaseServiceOffering");
        const offering = {
          organizationId: "organization",
          serviceId: "service",
          scopeNodeId: "scope",
          displayName: "Offering",
          inventoryMode: "ON_DEMAND",
          priceDefinition: null,
          state: "ACTIVE",
        };
        await expect(offerings.insert({
          ...offering,
          serviceOfferingId: "invalid-owner-offering",
          ownerKind: "ORGANIZATION",
          ownerPrincipalId: "principal",
          visibility: "PUBLIC",
        })).rejects.toThrow();
        await expect(offerings.insert({
          ...offering,
          serviceOfferingId: "invalid-visibility-offering",
          ownerKind: "ORGANIZATION",
          ownerPrincipalId: null,
          visibility: "UNKNOWN",
        })).rejects.toThrow();
        await expect(offerings.insert({
          ...offering,
          serviceOfferingId: "valid-offering",
          ownerKind: "ORGANIZATION",
          ownerPrincipalId: null,
          visibility: "INVITE_ONLY",
        })).resolves.toBeDefined();
        await expect(resourceInsert(
          dataSource,
          dialect,
          "unlimited-with-value",
          "UNLIMITED",
          1,
        )).rejects.toThrow();
        await expect(resourceInsert(
          dataSource,
          dialect,
          "unlimited-capacity",
          "UNLIMITED",
          null,
        )).resolves.toBeDefined();

        const stored = await dataSource
          .getRepository("ReserbaseResource")
          .findOneByOrFail({
            organizationId: "organization",
            resourceId: "maximum-capacity",
          });
        expect(stored.capacityValue).toBe(Number.MAX_SAFE_INTEGER);
        expect(typeof stored.capacityValue).toBe("number");

        const unlimited = await dataSource
          .getRepository("ReserbaseResource")
          .findOneByOrFail({
            organizationId: "organization",
            resourceId: "unlimited-capacity",
          });
        expect(unlimited.capacityValue).toBeNull();
      } finally {
        try {
          if (dataSource?.isInitialized) {
            await dataSource.destroy();
          }
        } finally {
          await fixture.dispose();
        }
      }
    },
    30_000,
  );
});
