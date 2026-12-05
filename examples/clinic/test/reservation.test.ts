import { requireOrganizationContext } from "@reserbase/core";
import { createBookingSeriesService } from "@reserbase/server";
import { createDatabaseNamespace, createReserbaseDataSourceConfiguration, readDatabaseTime } from "@reserbase/typeorm";
import { DataSource } from "typeorm";
import { afterEach, describe, expect, test } from "vitest";

import {
  clinicEvidenceInstants,
  createClinicFixture,
  type ClinicFixture,
} from "../src/fixture.js";

import { clinicDatabaseExtensions, clinicIds, clinicOffering, prepareClinicBooking, seedClinic } from "../src/release-clinic.js";
import { createClinicHost } from "../src/reserbase.js";
import { clinicDate, clinicHeaders, clinicTime, issueClinicSession } from "./release-scenarios.js";

test("clinic cancellation accepts scheduling codes and redacts historical free text", async () => {
  const origin = "http://127.0.0.1:3101";
  const host = createClinicHost({ NODE_ENV: "test", RESERBASE_PUBLIC_ORIGIN: origin });
  try {
    await host.migrateDataSource();
    await seedClinic(host.dataSource);
    const token = await issueClinicSession(host);
    const api = origin + host.publicMountPaths.apiPath;
    const headers = clinicHeaders(token, origin);
    async function post(path: string, body: object, idempotencyKey: string) {
      return host.next.POST(new Request(api + path, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json", "idempotency-key": idempotencyKey },
        body: JSON.stringify(body),
      }));
    }
    const created = await post("/bookings", {
      serviceOfferingId: clinicOffering(clinicIds.general),
      requestedTime: { kind: "ON_DEMAND", timeZone: "UTC", ...clinicTime(await clinicDate(host)) },
      participantIds: [],
      partySize: 1,
      resourceSelections: [],
      extensionData: { clinic: { specialtyId: clinicIds.general, visitType: "INITIAL" } },
    }, "clinic-book");
    expect(created.status).toBe(201);
    const { bookingId } = await created.json() as { bookingId: string };
    const bookingPath = `/bookings/${bookingId}`;
    const records = host.dataSource.getRepository("ReserbaseBooking");
    const where = { organizationId: clinicIds.organization, bookingId };
    const text = "A personal scheduling note";
    const rejected = await post(`${bookingPath}/cancel`, { reason: text }, "clinic-cancel");
    expect(rejected.status).toBe(400);
    expect(await rejected.text()).not.toContain(text);
    await expect(records.findOneByOrFail(where)).resolves.toMatchObject({
      status: "CONFIRMED", cancellationReason: null,
    });

    const cancelled = await post(`${bookingPath}/cancel`, { reason: "CUSTOMER_REQUEST" }, "clinic-cancel");
    expect(cancelled.status).toBe(200);
    await expect(records.findOneByOrFail(where)).resolves.toMatchObject({
      status: "CANCELLED", cancellationReason: "CUSTOMER_REQUEST",
    });
    const read = (path: string) => host.next.GET(new Request(api + path, { headers }));
    const allowed = await read(bookingPath);
    expect(await allowed.json()).toMatchObject({ cancellationReason: "CUSTOMER_REQUEST" });

    await records.update(where, { cancellationReason: text });
    const sanitized = await read(bookingPath);
    expect(await sanitized.json()).toMatchObject({ cancellationReason: null });
    const list = await read("/bookings");
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({ items: [{ bookingId, cancellationReason: null }] });
  } finally {
    if (host.dataSource.isInitialized) await host.dataSource.destroy();
  }
});

test("a clinic series replacement preserves prior scheduling choices unless explicitly changed", async () => {
  const namespace = createDatabaseNamespace({ dialect: "sqlite", tablePrefix: "clinic_series_" });
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database: ":memory:",
    ...createReserbaseDataSourceConfiguration(namespace, clinicDatabaseExtensions(namespace)),
  });
  await dataSource.initialize();
  try {
    await dataSource.runMigrations();
    await seedClinic(dataSource);
    const context = requireOrganizationContext({
      organizationId: clinicIds.organization,
      principal: { kind: "principal", principalId: clinicIds.customer },
      locale: "en", timeZone: "UTC", permissions: [], requestId: "clinic-series-intake",
    });
    const date = await readDatabaseTime(dataSource.manager);
    date.setUTCDate(date.getUTCDate() + 7);
    const service = createBookingSeriesService({ dataSource, preparePublicCreation: prepareClinicBooking });
    const offering = clinicOffering(clinicIds.cardiology);
    const selections = [{
      requirementId: `${offering}-practitioner`,
      targetKind: "RESOURCE" as const,
      targetId: clinicIds.cardiologist,
    }];
    const created = await service.createPublic(context, {
      serviceOfferingId: offering,
      firstLocalDate: date.toISOString().slice(0, 10),
      localStartTime: "10:10",
      durationMinutes: 30,
      timeZone: "UTC",
      recurrence: {
        frequency: "WEEKLY", intervalWeeks: 1, byWeekday: [date.getUTCDay() || 7],
        boundary: { kind: "COUNT", count: 1 },
      },
      exclusionRecurrenceIds: [],
      occurrenceIds: [],
      partySize: 1,
      participantIds: [],
      resourceSelections: selections,
      extensionData: { clinic: { specialtyId: clinicIds.cardiology, visitType: "INITIAL" } },
      idempotencyKey: "clinic-series-create",
    });
    const original = created.payload as { bookingSeriesId: string; bookingIds: string[] };
    const whole = { bookingSeriesId: original.bookingSeriesId, durationMinutes: 60, resourceSelections: selections };
    const edited = await service.editWholePublic(context, { ...whole, idempotencyKey: "clinic-series-duration" });
    const intake = dataSource.getRepository("ClinicSchedulingIntake");
    const replacement = edited.payload as { bookingIds: string[] };
    await expect(intake.findOneByOrFail({ bookingId: replacement.bookingIds[0] })).resolves.toMatchObject({
      specialtyId: clinicIds.cardiology, practitionerId: clinicIds.cardiologist, visitType: "INITIAL",
    });
    await expect(service.editWholePublic(context, {
      ...whole,
      extensionData: { clinic: { specialtyId: clinicIds.dermatology } },
      idempotencyKey: "clinic-series-incompatible-specialty",
    })).rejects.toMatchObject({ code: "PRACTITIONER_ELIGIBILITY_REJECTED" });
    await expect(intake.countBy({ organizationId: clinicIds.organization })).resolves.toBe(2);
    const editedAgain = await service.editWholePublic(context, {
      ...whole, extensionData: { clinic: { visitType: "FOLLOW_UP" } }, idempotencyKey: "clinic-series-follow-up",
    });
    const followUp = editedAgain.payload as { bookingIds: string[] };
    await expect(intake.findOneByOrFail({ bookingId: followUp.bookingIds[0] })).resolves.toMatchObject({
      specialtyId: clinicIds.cardiology, practitionerId: clinicIds.cardiologist, visitType: "FOLLOW_UP",
    });
    await expect(intake.findOneByOrFail({ bookingId: original.bookingIds[0] })).resolves.toMatchObject({
      visitType: "INITIAL",
    });
  } finally {
    await dataSource.destroy();
  }
});

const openFixtures = new Set<ClinicFixture>();

afterEach(async () => {
  await Promise.all([...openFixtures].map((fixture) => fixture.close()));
  openFixtures.clear();
});

async function fixture() {
  const created = await createClinicFixture();
  openFixtures.add(created);
  return created;
}

describe("clinic reservation engine evidence", () => {
  test("CL-01 engine evidence: a specified specialty and eligible practitioner in scope are booked together", async () => {
    const clinic = await fixture();

    await expect(clinic.reserve({
      bookingId: "specified-pair",
      practitionerId: "practitioner-cardiology",
      specialtyId: "cardiology",
    })).resolves.toMatchObject({
      outcome: { category: "CREATED", payload: { status: "CONFIRMED" } },
      practitionerId: "practitioner-cardiology",
      specialtyId: "cardiology",
    });
    await expect(clinic.allocations("specified-pair")).resolves.toEqual([
      expect.objectContaining({ targetId: "practitioner-cardiology" }),
    ]);
  });

  test("CL-02 engine evidence: a specialty-only request selects an explicitly eligible practitioner", async () => {
    const clinic = await fixture();

    await expect(clinic.reserve({
      bookingId: "specialty-only",
      specialtyId: "cardiology",
    })).resolves.toMatchObject({
      practitionerId: "practitioner-cardiology",
      specialtyId: "cardiology",
    });
  });

  test("CL-03 engine evidence: a practitioner-only request derives an accepted specialty", async () => {
    const clinic = await fixture();

    await expect(clinic.reserve({
      bookingId: "practitioner-only",
      practitionerId: "practitioner-general",
    })).resolves.toMatchObject({
      practitionerId: "practitioner-general",
      specialtyId: "general",
    });
  });

  test("CL-04 engine evidence: an unspecified request stays inside the configured general pool", async () => {
    const clinic = await fixture();

    const result = await clinic.reserve({ bookingId: "general-pool" });

    expect(result).toMatchObject({
      practitionerId: "practitioner-general",
      specialtyId: "general",
    });
    expect(clinic.generalPool()).toEqual(["practitioner-general"]);
    expect(clinic.organizationPractitioners()).toContain("practitioner-unlisted");
    expect(clinic.generalPool()).not.toContain("practitioner-unlisted");
  });

  test("CL-05 engine evidence: an incompatible pairing fails before inventory is reserved", async () => {
    const clinic = await fixture();
    const before = await clinic.counts();

    await expect(clinic.reserve({
      bookingId: "incompatible-pair",
      practitionerId: "practitioner-general",
      specialtyId: "cardiology",
    })).rejects.toMatchObject({ code: "PRACTITIONER_ELIGIBILITY_REJECTED" });
    await expect(clinic.reserve({
      bookingId: "outside-scope",
      practitionerId: "practitioner-outside-scope",
      specialtyId: "cardiology",
    })).rejects.toMatchObject({ code: "PRACTITIONER_ELIGIBILITY_REJECTED" });
    await expect(clinic.counts()).resolves.toEqual(before);
  });

  test("CL-06 engine evidence: persisted scheduling metadata excludes clinical records and invented fields", async () => {
    const clinic = await fixture();
    const result = await clinic.reserve({
      bookingId: "minimal-scheduling-data",
      practitionerId: "practitioner-general",
      specialtyId: "general",
      schedulingFields: { visitType: "INITIAL" },
    });

    await expect(clinic.bookingSnapshot("minimal-scheduling-data"))
      .resolves.toEqual({
        createdByPrincipalId: "customer",
        endInstant: clinicEvidenceInstants.end,
        externalIdentifiers: { clinicIntakeId: "intake-minimal-scheduling-data" },
        metadata: {
          practitionerId: "practitioner-general",
          schedulingFields: { visitType: "INITIAL" },
          specialtyId: "general",
        },
        startInstant: clinicEvidenceInstants.start,
        timeZone: "UTC",
      });
    const serializedEvidence = JSON.stringify({
      audit: await clinic.auditSummary("minimal-scheduling-data"),
      booking: await clinic.bookingSnapshot("minimal-scheduling-data"),
      outcome: result.outcome,
    });
    expect(serializedEvidence)
      .not.toMatch(/diagnosis|prescription|clinicalNotes|medicalRecord/i);
  });

  test("CL-07 engine evidence: last eligible capacity cannot fall back to another specialty or scope", async () => {
    const clinic = await fixture();

    const attempts = await clinic.competeReservations(Array.from(
      { length: 4 },
      (_, index) => ({
        bookingId: `cardiology-contender-${index}`,
        specialtyId: "cardiology",
      }),
    ));

    expect(attempts.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    const losers = attempts.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    expect(losers).toHaveLength(3);
    expect(losers.every(({ reason }) => (
      typeof reason === "object"
      && reason !== null
      && "code" in reason
      && reason.code === "INVENTORY_CAPACITY_CONFLICT"
    ))).toBe(true);
    await expect(clinic.committedAllocationTargets()).resolves.toEqual([
      "practitioner-cardiology",
    ]);
    await expect(clinic.availableIneligiblePractitioners()).resolves.toEqual([
      "practitioner-dermatology",
      "practitioner-general",
      "practitioner-outside-scope",
    ]);
    expect(clinic.evidenceSurface).toBe("ENGINE_EVIDENCE");
    expect(clinic.evidenceLimitations).toContain(
      "REST and public extension contracts remain Stage 3 evidence",
    );
  });
});
