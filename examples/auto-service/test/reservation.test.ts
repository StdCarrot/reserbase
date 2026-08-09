import { afterEach, describe, expect, test } from "vitest";

import {
  createAutoServiceFixture,
  type AutoServiceFixture,
} from "../src/fixture.js";

const openFixtures = new Set<AutoServiceFixture>();

afterEach(async () => {
  await Promise.all([...openFixtures].map((fixture) => fixture.close()));
  openFixtures.clear();
});

async function fixture() {
  const created = await createAutoServiceFixture();
  openFixtures.add(created);
  return created;
}

describe("auto-service reservation engine evidence", () => {
  test("VS-01 engine evidence: accepted vehicle facts remain host-owned and the booking keeps only a stable reference", async () => {
    const autoService = await fixture();

    await expect(autoService.reserve({
      bookingId: "accepted-vehicle",
      serviceKind: "MANUFACTURER_SERVICE",
      vehicle: {
        vehicleId: "vehicle-accepted",
        category: "CAR",
        manufacturer: "ACME",
        model: "Roadster",
      },
    })).resolves.toMatchObject({ body: { status: "CONFIRMED" } });

    await expect(autoService.vehicle("vehicle-accepted")).resolves.toEqual({
      bookingId: "accepted-vehicle",
      category: "CAR",
      manufacturer: "ACME",
      model: "Roadster",
      vehicleId: "vehicle-accepted",
    });
    await expect(autoService.bookingSnapshot("accepted-vehicle"))
      .resolves.toMatchObject({
        externalIdentifiers: { vehicleId: "vehicle-accepted" },
        metadata: {},
      });
    expect(autoService.coreBookingColumns()).not.toEqual(expect.arrayContaining([
      "vehicleCategory",
      "vehicleManufacturer",
      "vehicleModel",
    ]));
  });

  test("VS-02 engine evidence: a generic inspection preserves omitted vehicle facts", async () => {
    const autoService = await fixture();

    await autoService.reserve({
      bookingId: "generic-vehicle",
      serviceKind: "GENERIC_INSPECTION",
      vehicle: { vehicleId: "vehicle-generic" },
    });

    await expect(autoService.vehicle("vehicle-generic")).resolves.toEqual({
      bookingId: "generic-vehicle",
      category: null,
      manufacturer: null,
      model: null,
      vehicleId: "vehicle-generic",
    });
  });

  test("VS-03 and CX-10 engine evidence: invalid or cross-tenant vehicle facts fail before reservation", async () => {
    const autoService = await fixture();
    const before = await autoService.counts();

    await expect(autoService.reserve({
      bookingId: "missing-category",
      serviceKind: "CATEGORY_SERVICE",
      vehicle: { vehicleId: "vehicle-missing-category" },
    })).rejects.toMatchObject({ code: "VEHICLE_COMPATIBILITY_REJECTED" });
    await expect(autoService.reserve({
      bookingId: "wrong-manufacturer",
      serviceKind: "MANUFACTURER_SERVICE",
      vehicle: {
        vehicleId: "vehicle-wrong-manufacturer",
        category: "CAR",
        manufacturer: "OTHER",
      },
    })).rejects.toMatchObject({ code: "VEHICLE_COMPATIBILITY_REJECTED" });
    await expect(autoService.findVehicleInActiveOrganization("other-vehicle"))
      .resolves.toBeNull();
    await expect(autoService.counts()).resolves.toEqual(before);
  });

  test("VS-04 engine evidence: automatic technician and bay assignment commits completely or not at all", async () => {
    const autoService = await fixture();

    await expect(autoService.reserve({
      bookingId: "complete-combination",
      serviceKind: "GENERIC_INSPECTION",
      vehicle: { vehicleId: "vehicle-complete" },
    })).resolves.toMatchObject({
      body: {
        allocationIds: [
          "complete-combination-bay",
          "complete-combination-technician",
        ],
      },
    });
    await expect(autoService.allocations("complete-combination"))
      .resolves.toEqual([
        expect.objectContaining({ targetId: "bay-a" }),
        expect.objectContaining({ targetId: "technician-a" }),
      ]);

    await autoService.reserve({
      bookingId: "occupied-bay",
      serviceKind: "GENERIC_INSPECTION",
      selectedBayId: "bay-b",
      selectedTechnicianId: "technician-b",
      vehicle: { vehicleId: "vehicle-occupied-bay" },
    });
    const before = await autoService.counts();
    await expect(autoService.reserve({
      bookingId: "partial-allocation-forbidden",
      serviceKind: "GENERIC_INSPECTION",
      selectedBayId: "bay-b",
      selectedTechnicianId: "technician-c",
      vehicle: { vehicleId: "vehicle-partial" },
    })).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    await expect(autoService.counts()).resolves.toEqual(before);
    await expect(autoService.allocations("partial-allocation-forbidden"))
      .resolves.toEqual([]);
  });

  test("VS-05 engine evidence: competing combinations use complete shared inventory transactions", async () => {
    const autoService = await fixture();

    const attempts = await autoService.competeReservations([
      {
        bookingId: "combination-one",
        serviceKind: "GENERIC_INSPECTION",
        selectedBayId: "bay-a",
        selectedTechnicianId: "technician-a",
        vehicle: { vehicleId: "vehicle-one" },
      },
      {
        bookingId: "combination-two",
        serviceKind: "GENERIC_INSPECTION",
        selectedBayId: "bay-a",
        selectedTechnicianId: "technician-b",
        vehicle: { vehicleId: "vehicle-two" },
      },
    ]);

    expect(attempts.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    expect(attempts.filter(({ status }) => status === "rejected"))
      .toHaveLength(1);
    expect(attempts.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    )[0]?.reason).toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    await expect(autoService.counts()).resolves.toMatchObject({
      allocations: 2,
      bookings: 1,
      vehicles: 1,
    });
    expect(autoService.canonicalGuardTargets([
      "technician-b",
      "bay-a",
      "technician-a",
    ])).toEqual(["bay-a", "technician-a", "technician-b"]);
  });

  test("VS-06 engine evidence: failed replacement-first reassignment preserves the original combination", async () => {
    const autoService = await fixture();
    await autoService.reserve({
      bookingId: "appointment",
      serviceKind: "GENERIC_INSPECTION",
      selectedBayId: "bay-a",
      selectedTechnicianId: "technician-a",
      vehicle: { vehicleId: "vehicle-appointment" },
    });
    await autoService.reserve({
      bookingId: "competing-appointment",
      serviceKind: "GENERIC_INSPECTION",
      selectedBayId: "bay-b",
      selectedTechnicianId: "technician-b",
      vehicle: { vehicleId: "vehicle-competing" },
    });

    await expect(autoService.reassignTechnician({
      bookingId: "appointment",
      replacementTechnicianId: "technician-b",
    })).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    await expect(autoService.allocations("appointment")).resolves.toEqual([
      expect.objectContaining({ targetId: "bay-a" }),
      expect.objectContaining({ targetId: "technician-a" }),
    ]);
    await expect(autoService.allocations("competing-appointment"))
      .resolves.toEqual([
        expect.objectContaining({ targetId: "bay-b" }),
        expect.objectContaining({ targetId: "technician-b" }),
      ]);
    await expect(autoService.counts()).resolves.toMatchObject({
      allocations: 4,
      bookings: 2,
    });
  });

  test("CX-13 engine evidence: host and core migrations share one prefixed SQLite DataSource", async () => {
    const autoService = await fixture();
    const evidence = await autoService.namespaceEvidence();

    expect(evidence.tables).toEqual(expect.arrayContaining([
      "auto_service_booking",
      "auto_service_host_vehicle",
    ]));
    expect(evidence.migrationNames).toContain(
      "CreateAutoServiceVehicle0000000000010",
    );
    expect(evidence.sqliteCrossProcessSafetyClaimed).toBe(false);
    expect(autoService.evidenceSurface).toBe("ENGINE_EVIDENCE");
    expect(autoService.evidenceLimitations).toContain(
      "REST, extension registration, and browser administration remain Stage 3 evidence",
    );
  });
});
