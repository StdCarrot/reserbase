import { createDatabaseFixture } from "@reserbase/testing";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
} from "@reserbase/typeorm";
import { describe, expect, test } from "vitest";

import {
  autoServiceExtension,
  autoServiceVehicleEntityName,
  createAutoServiceVehicleEntity,
  createAutoServiceVehicleMigration,
  validateAutoServiceVehicleCompatibility,
} from "../src/extension.js";

const modes = [
  "PostgreSQL schema",
  "MySQL database",
  "MySQL prefix",
  "SQLite prefix",
] as const;

function namespaceFor(
  mode: typeof modes[number],
  namespaceDatabaseName: string,
) {
  if (mode === "PostgreSQL schema") {
    return createDatabaseNamespace({
      dialect: "postgres",
      schema: "auto_service_extension",
    });
  }
  if (mode === "MySQL database") {
    return createDatabaseNamespace({
      dialect: "mysql",
      database: namespaceDatabaseName,
    });
  }
  if (mode === "MySQL prefix") {
    return createDatabaseNamespace({
      dialect: "mysql",
      tablePrefix: "auto_service_extension_",
    });
  }
  return createDatabaseNamespace({
    dialect: "sqlite",
    tablePrefix: "auto_service_extension_",
  });
}

describe("auto-service extension contract", () => {
  test("declares vehicle persistence, validation, route, permission, and navigation once", () => {
    expect(Object.isFrozen(autoServiceExtension)).toBe(true);
    expect(autoServiceExtension.name).toBe("auto-service");
    expect(autoServiceExtension.entities).toEqual([{
      name: "vehicle",
      declaration: createAutoServiceVehicleEntity,
    }]);
    expect(autoServiceExtension.migrations).toEqual([{
      name: "vehicle-table",
      declaration: createAutoServiceVehicleMigration,
    }]);
    expect(autoServiceExtension.preCommitValidators).toEqual([{
      name: "vehicle-compatibility",
      timeoutMilliseconds: 250,
      validate: validateAutoServiceVehicleCompatibility,
    }]);
    expect(autoServiceExtension.postCommitEffects).toEqual([]);
    expect(autoServiceExtension.permissions).toEqual([{
      name: "manage",
      description: "Manage auto-service vehicle facts",
      permissionId: "reserbase.extension.auto-service.manage",
    }]);
    expect(autoServiceExtension.routes).toEqual([
      expect.objectContaining({
        path: "/extensions/auto-service/vehicles/{vehicleId}",
        permissionId: "reserbase.extension.auto-service.manage",
      }),
      expect.objectContaining({
        path: "/extensions/auto-service/vehicle-summaries/{vehicleId}",
        permissionId: "reserbase.extension.auto-service.manage",
      }),
    ]);
    expect(autoServiceExtension.administrationNavigation).toEqual([{
      name: "vehicles",
      label: "Vehicles",
      path: "/extensions/auto-service/vehicles",
      permissionId: "reserbase.extension.auto-service.manage",
    }]);

    expect(() => validateAutoServiceVehicleCompatibility({
      serviceKind: "MANUFACTURER_SERVICE",
      vehicle: { vehicleId: "vehicle", category: "CAR", manufacturer: "OTHER" },
    })).toThrowError(expect.objectContaining({
      code: "VEHICLE_COMPATIBILITY_REJECTED",
    }));
  });

  test.each(modes)(
    "shares one DataSource and exactly reverses host persistence in %s mode",
    async (mode) => {
      const dialect = mode === "PostgreSQL schema"
        ? "postgres"
        : mode.startsWith("MySQL")
          ? "mysql"
          : "sqlite";
      const fixture = await createDatabaseFixture(dialect);
      const namespace = namespaceFor(mode, fixture.namespaceDatabaseName);
      const configuration = createReserbaseDataSourceConfiguration(namespace);
      const dataSource = fixture.createDataSource({
        ...configuration,
        entities: [
          ...configuration.entities,
          createAutoServiceVehicleEntity(namespace),
        ],
        migrations: [
          ...configuration.migrations,
          createAutoServiceVehicleMigration(namespace),
        ],
      });

      try {
        await dataSource.initialize();
        await dataSource.runMigrations();
        await dataSource.getRepository(autoServiceVehicleEntityName).insert({
          organizationId: "organization-a",
          vehicleId: "vehicle-a",
          bookingId: "booking-a",
          category: "CAR",
          manufacturer: "ACME",
          model: "Roadster",
        });

        await expect(dataSource.getRepository(autoServiceVehicleEntityName).count())
          .resolves.toBe(1);
        await expect(dataSource.getRepository("ReserbaseBooking").count())
          .resolves.toBe(0);

        await dataSource.undoLastMigration();

        await expect(dataSource.getRepository(autoServiceVehicleEntityName).count())
          .rejects.toBeInstanceOf(Error);
        await expect(dataSource.getRepository("ReserbaseBooking").count())
          .resolves.toBe(0);
      } finally {
        try {
          if (dataSource.isInitialized) {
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
