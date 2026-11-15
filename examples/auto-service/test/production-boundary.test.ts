import { requireOrganizationContext, StableError } from "@reserbase/core";
import { createBookingService } from "@reserbase/server";
import { createDatabaseNamespace, createReserbaseDataSourceConfiguration, readDatabaseTime } from "@reserbase/typeorm";
import { DataSource } from "typeorm";
import { expect, test } from "vitest";

import { vehicleCatalog, vehicleWindow } from "../src/catalog.js";
import {
  autoServiceVehicleEntityName,
  createAutoServiceVehicleEntity,
  createAutoServiceVehicleMigration,
} from "../src/extension.js";
import { seedVehicleCatalog } from "./vehicle-seed.js";

test("vehicle persistence failure rolls back the booking, inventory, and delivery together", async () => {
  const namespace = createDatabaseNamespace({ dialect: "sqlite", tablePrefix: "vehicle_" });
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database: ":memory:",
    ...createReserbaseDataSourceConfiguration(namespace, {
      extensionEntities: [createAutoServiceVehicleEntity(namespace)],
      extensionMigrations: [createAutoServiceVehicleMigration(namespace)],
    }),
  });
  await dataSource.initialize();
  try {
    await dataSource.runMigrations();
    await seedVehicleCatalog(dataSource);
    const { organizationId, offeringId } = vehicleCatalog;
    const context = requireOrganizationContext({
      organizationId,
      principal: { kind: "principal", principalId: "customer" },
      locale: "en",
      timeZone: "UTC",
      permissions: [],
      requestId: "vehicle-persistence",
    });
    const before = await dataSource.getRepository("ReserbaseOutboxRecord").count();
    const service = createBookingService({
      dataSource,
      async preparePublicCreation({ manager }) {
        return {
          externalIdentifiers: { "auto-service.vehicleId": "vehicle-failed" },
          async persist(bookingId) {
            await manager.getRepository(autoServiceVehicleEntityName).insert({
              organizationId,
              vehicleId: "vehicle-failed",
              bookingId,
            });
            throw new StableError("VEHICLE_STORAGE_REJECTED", "Vehicle storage rejected the booking.");
          },
        };
      },
    });
    await expect(service.createPublic(context, {
      serviceOfferingId: offeringId,
      requestedTime: vehicleWindow(await readDatabaseTime(dataSource.manager)),
      partySize: 1,
      participantIds: [],
      resourceSelections: [],
      idempotencyKey: "vehicle-persistence",
    })).rejects.toMatchObject({ code: "VEHICLE_STORAGE_REJECTED" });
    for (const entityName of [
      "ReserbaseBooking", "ReserbaseBookingAllocation", "ReserbaseAuditEntry",
      "ReserbaseIdempotencyRecord", autoServiceVehicleEntityName,
    ]) {
      await expect(dataSource.getRepository(entityName).countBy({ organizationId })).resolves.toBe(0);
    }
    await expect(dataSource.getRepository("ReserbaseOutboxRecord").count()).resolves.toBe(before);
  } finally {
    await dataSource.destroy();
  }
});
