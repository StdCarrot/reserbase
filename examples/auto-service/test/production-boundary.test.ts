import { requireOrganizationContext, StableError } from "@reserbase/core";
import { createBookingSeriesService, createBookingService } from "@reserbase/server";
import { createDatabaseNamespace, createReserbaseDataSourceConfiguration, readDatabaseTime } from "@reserbase/typeorm";
import { DataSource } from "typeorm";
import { expect, test } from "vitest";

import { prepareVehicleBooking } from "../src/booking-extension.js";
import { vehicleCatalog, vehicleWindow } from "../src/catalog.js";
import { createAutoServiceProductionHost } from "../src/reserbase.js";
import {
  autoServiceVehicleEntityName,
  createAutoServiceVehicleEntity,
  createAutoServiceVehicleMigration,
} from "../src/extension.js";
import { seedVehicleCatalog } from "./vehicle-seed.js";

test("the vehicle administration projection omits linkage while the detail contract retains it", async () => {
  const origin = "http://127.0.0.1:3101";
  const host = createAutoServiceProductionHost({ NODE_ENV: "test", RESERBASE_PUBLIC_ORIGIN: origin });
  const { organizationId } = vehicleCatalog;
  try {
    await host.migrateDataSource();
    await seedVehicleCatalog(host.dataSource);
    await host.dataSource.getRepository(autoServiceVehicleEntityName).insert({
      organizationId, vehicleId: "vehicle-one", bookingId: "booking-one", category: "CAR", manufacturer: "ACME", model: null,
    });
    const session = await host.authAdapter.identity.issueSession({
      principalId: "administrator", organizationId, source: "PASSWORD", permissionVersion: 0, expiresInSeconds: 600,
    });
    const customer = await host.authAdapter.identity.issueSession({
      principalId: "customer", organizationId, source: "PASSWORD", permissionVersion: 0, expiresInSeconds: 600,
    });
    const base = origin + host.publicMountPaths.apiPath + "/extensions/auto-service";
    const headers = { cookie: `__Host-reserbase_session=${session.token}` };
    for (const route of ["vehicles", "vehicle-summaries"]) {
      expect(host.server.openApiDocument).toHaveProperty(
        ["paths", `/extensions/auto-service/${route}/{vehicleId}`, "get", "security"],
        [{ bearerAuth: [] }],
      );
      const url = `${base}/${route}/vehicle-one`;
      const anonymous = await host.next.GET(new Request(url));
      expect(anonymous.ok).toBe(false);
      const forbidden = await host.next.GET(new Request(url, {
        headers: { cookie: `__Host-reserbase_session=${customer.token}` },
      }));
      expect(forbidden.status).toBe(404);
    }
    const detail = await host.next.GET(new Request(base + "/vehicles/vehicle-one", { headers }));
    const summary = await host.next.GET(new Request(base + "/vehicle-summaries/vehicle-one", { headers }));
    expect(detail.status).toBe(200);
    expect(summary.status).toBe(200);
    const facts = { vehicleId: "vehicle-one", category: "CAR", manufacturer: "ACME", model: null };
    expect(await detail.json()).toEqual({ ...facts, bookingId: "booking-one" });
    expect(await summary.json()).toEqual(facts);
  } finally {
    if (host.dataSource.isInitialized) await host.dataSource.destroy();
  }
});

test("auto-service booking preparation rolls back failed linked bookings and preserves generic recurrence", async () => {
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
      permissions: [{ permissionId: "reserbase.booking.create" }],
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

    const series = createBookingSeriesService({ dataSource, preparePublicCreation: prepareVehicleBooking });
    const firstLocalDate = vehicleWindow(await readDatabaseTime(dataSource.manager)).startInstant.slice(0, 10);
    const seriesCommand = {
      serviceOfferingId: "vehicle-category",
      firstLocalDate,
      localStartTime: "10:00",
      durationMinutes: 60,
      timeZone: "UTC",
      recurrence: {
        frequency: "WEEKLY" as const,
        intervalWeeks: 1,
        byWeekday: [new Date(firstLocalDate).getUTCDay() || 7],
        boundary: { kind: "COUNT" as const, count: 2 },
      },
      exclusionRecurrenceIds: [],
      occurrenceIds: [],
      partySize: 1,
      participantIds: [],
      resourceSelections: [],
      idempotencyKey: "vehicle-series",
    };
    await expect(series.createPublic(context, seriesCommand)).rejects.toMatchObject({
      code: "VEHICLE_COMPATIBILITY_REJECTED",
    });
    await expect(series.createPublic(context, {
      ...seriesCommand,
      extensionData: { "auto-service": { vehicleId: "one-vehicle", category: "CAR" } },
    })).rejects.toMatchObject({ code: "BOOKING_EXTENSION_UNSUPPORTED" });
    await expect(dataSource.getRepository("ReserbaseBooking").countBy({ organizationId })).resolves.toBe(0);
    await expect(series.createPublic(context, {
      ...seriesCommand, serviceOfferingId: offeringId,
    })).resolves.toMatchObject({ category: "CREATED" });
  } finally {
    await dataSource.destroy();
  }
});
