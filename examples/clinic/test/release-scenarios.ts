import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import type { ReleaseScenarioCase, ReleaseScenarioContext } from "@reserbase/testing";
import { readDatabaseTime } from "@reserbase/typeorm";

import { clinicIds as id, clinicOffering, clinicRoute, seedClinic } from "../src/release-clinic.ts";
import { createClinicHost } from "../src/reserbase.ts";

import { clinicContention } from "./release-contention.ts";

const api = "/api/reserbase/v1";
const csrf = "clinic-acceptance-csrf";
type Host = ReturnType<typeof createClinicHost>;
type ResponseValue = Readonly<Record<string, unknown>>;

export async function clinicDate(host: Host) {
  const now = await readDatabaseTime(host.dataSource.manager);
  now.setUTCDate(now.getUTCDate() + 10);
  return now.toISOString().slice(0, 10);
}

export function clinicTime(date: string, time = "09:10", minutes = 30) {
  const startInstant = `${date}T${time}:00.000Z`;
  return { startInstant, endInstant: new Date(Date.parse(startInstant) + minutes * 60_000).toISOString() };
}

export async function issueClinicSession(host: Host, principalId: string = id.customer) {
  return (await host.authAdapter.identity.issueSession({
    organizationId: id.organization, principalId, source: "PASSWORD", permissionVersion: 0, expiresInSeconds: 1_800,
  })).token;
}

export function clinicHeaders(token: string, origin?: string) {
  return {
    cookie: `__Host-reserbase_session=${token}; __Host-reserbase.csrf=${csrf}`,
    "x-csrf-token": csrf,
    ...(origin === undefined ? {} : { origin }),
  };
}

async function request(origin: string, token: string, path: string, body?: unknown) {
  const headers = new Headers(clinicHeaders(token, origin));
  const requestId = randomUUID();
  headers.set("x-request-id", requestId);
  if (body !== undefined) {
    headers.set("content-type", "application/json");
    headers.set("idempotency-key", randomUUID());
  }
  const response = await fetch(origin + api + path, {
    method: body === undefined ? "GET" : "POST",
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(15_000),
  });
  return { status: response.status, body: await response.json() as ResponseValue, requestId };
}

function jsonColumn(value: unknown) {
  return typeof value === "string" ? JSON.parse(value) as unknown : value;
}

async function privacyDiagnostics(ctx: ReleaseScenarioContext, requests: readonly { requestId: string; status: number }[]) {
  for (let attempt = 0; attempt < 40; attempt++) {
    const { stdout, stderr } = ctx.originOutput(0);
    const records = [...stdout.matchAll(/^Clinic request diagnostic (\{[^\r\n]+\})$/gmu)]
      .map(([, record]) => JSON.parse(record) as { requestId?: string; status: number; event: string });
    if (requests.every(({ requestId, status }) => records.some((record) =>
      record.requestId === requestId && record.status === status && record.event === "request.completed"
    ))) return stdout + "\n" + stderr;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("The production clinic did not emit diagnostics for all observed requests.");
}

const nominations = {
  "CL-01": { specialtyId: id.cardiology, practitionerId: id.cardiologist },
  "CL-02": { specialtyId: id.cardiology },
  "CL-03": { practitionerId: id.generalist },
  "CL-04": {},
  "CL-06": { specialtyId: id.general, practitionerId: id.generalist, visitType: "INITIAL" },
} as const;

async function committed(host: Host, bookingId: string) {
  const where = { organizationId: id.organization, bookingId };
  const booking = await host.dataSource.getRepository("ReserbaseBooking").findOneByOrFail(where);
  const allocations = await host.dataSource.getRepository("ReserbaseBookingAllocation").findBy(where);
  const audit = await host.dataSource.getRepository("ReserbaseAuditEntry").findBy({
    organizationId: id.organization, targetId: bookingId,
  });
  assert.equal(booking.createdByPrincipalId, id.customer);
  assert.equal(booking.status, "CONFIRMED");
  assert.equal(allocations.length, 1);
  assert.equal(Number(allocations[0].quantity), 1);
  assert(audit.some(({ action }) => action === "booking.created"));
  return { booking, allocations, audit };
}

async function clinicScenario(ctx: ReleaseScenarioContext) {
  const host = createClinicHost(ctx.env);
  try {
    await host.migrateDataSource();
    await seedClinic(host.dataSource);
    const token = await issueClinicSession(host);
    const dates = clinicTime(await clinicDate(host));
    const book = (choices: Readonly<Record<string, unknown>>, origin = ctx.origin) => {
      const { specialtyId, practitionerId } = choices;
      const offering = clinicOffering(typeof specialtyId === "string" ? specialtyId
        : practitionerId === id.cardiologist ? id.cardiology : id.general);
      return request(origin, token, clinicRoute, {
        serviceOfferingId: offering,
        requestedTime: { kind: "ON_DEMAND", timeZone: "UTC", ...dates },
        participantIds: [],
        partySize: 1,
        resourceSelections: practitionerId === undefined ? [] : [{
          requirementId: `${offering}-practitioner`,
          targetKind: "RESOURCE",
          targetId: practitionerId,
        }],
        extensionData: { clinic: choices },
      });
    };
    const where = { organizationId: id.organization };
    const tables = ["ReserbaseBooking", "ReserbaseBookingAllocation", "ReserbaseAuditEntry",
      "ReserbaseOutboxRecord", "ClinicSchedulingIntake"];
    const counts = () => Promise.all(tables.map((name) => host.dataSource.getRepository(name).countBy(where)));
    if (ctx.id === "CL-05") {
      const initial = await counts();
      const rejected = [];
      for (const practitionerId of [id.generalist, id.outsidePractitioner]) {
        const outcome = await book({ specialtyId: id.cardiology, practitionerId });
        assert.equal(outcome.status, 422, JSON.stringify(outcome.body));
        assert.equal(outcome.body.code, "PRACTITIONER_ELIGIBILITY_REJECTED");
        rejected.push(outcome.body.code);
      }
      assert.deepEqual(await counts(), initial);
      ctx.record({ publicState: { rejected }, persistedState: { bookings: initial[0], allocations: initial[1] }, locale: "en", timeZone: "UTC" });
      return;
    }

    if (ctx.id === "CL-07") {
      const localDate = dates.startInstant.slice(0, 10);
      const alternative = async () => {
        const evidence = [];
        for (const offeringId of [clinicOffering(id.general), clinicOffering(id.dermatology), id.outsideOffering]) {
          const { status, body } = await request(
            ctx.origin, token, "/availability?" + new URLSearchParams({
              serviceOfferingId: offeringId, startLocalDate: localDate, endLocalDate: localDate,
              durationMinutes: "30",
            }),
          );
          assert.equal(status, 200, JSON.stringify(body));
          assert(Array.isArray(body) && body.some(({ startInstant }) => startInstant === dates.startInstant));
          evidence.push(body);
        }
        return evidence;
      };
      const priorAlternatives = await alternative();
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => { release = resolve; });
      const competing = Array.from({ length: 4 }, async (_, index) => {
        await barrier;
        return book({ specialtyId: id.cardiology }, ctx.origins[index % ctx.origins.length]);
      });
      release();
      const results = await Promise.all(competing);
      const successes = results.filter(({ status }) => status === 201);
      const conflicts = results.filter(({ status }) => status === 409);
      assert.equal(successes.length, 1, JSON.stringify(results));
      assert.equal(conflicts.length, 3, JSON.stringify(results));
      assert(conflicts.every(({ body }) => ["INVENTORY_CAPACITY_CONFLICT", "RESOURCE_ASSIGNMENT_CONFLICT"].includes(String(body.code))));
      const { allocations } = await committed(host, String(successes[0].body.bookingId));
      assert.equal(allocations[0].targetId, id.cardiologist);
      const rows = await host.dataSource.getRepository("ReserbaseBookingAllocation").findBy(where);
      assert.deepEqual(rows.map(({ targetId }) => targetId), [id.cardiologist]);
      assert.deepEqual(await alternative(), priorAlternatives);
      assert.equal(await host.dataSource.getRepository("ClinicSchedulingIntake").countBy(where), 1);
      ctx.record({
        publicState: { successes: 1, conflicts: 3, alternativesPreserved: true },
        persistedState: { target: id.cardiologist, allocations: rows.length, intakeCount: 1 },
        locale: "en", timeZone: "UTC",
      });
      return;
    }

    assert(Object.hasOwn(nominations, ctx.id), "Unknown clinic scenario.");
    const nomination = nominations[ctx.id as keyof typeof nominations];
    const result = await book(nomination);
    assert.equal(result.status, 201, JSON.stringify(result.body));
    const bookingId = String(result.body.bookingId);
    const persisted = await committed(host, bookingId);
    const read = await request(ctx.origin, token, `/bookings/${bookingId}`);
    assert.equal(read.status, 200);
    assert.equal(read.body.status, "CONFIRMED");
    const cardiology = ctx.id === "CL-01" || ctx.id === "CL-02";
    const practitioner = cardiology ? id.cardiologist : id.generalist;
    const specialty = cardiology ? id.cardiology : id.general;
    assert.equal(persisted.allocations[0].targetId, practitioner);
    assert.equal(persisted.booking.serviceOfferingId, clinicOffering(specialty));
    const intake = await host.dataSource.getRepository("ClinicSchedulingIntake").findOneByOrFail({
      ...where, bookingId,
    });
    assert.equal(intake.practitionerId, practitioner);
    assert.equal(intake.specialtyId, specialty);
    assert.deepEqual(jsonColumn(persisted.booking.externalIdentifiers), { clinicIntakeId: intake.intakeId });
    let privacyEvidence;
    if (ctx.id === "CL-06") {
      const sentinel = "REJECTED_FREE_TEXT_SENTINEL";
      const before = await counts();
      const unsafe = await book({ ...nomination, clinicalNotes: sentinel });
      assert.equal(unsafe.status, 400, JSON.stringify(unsafe.body));
      const cancellationPath = `/bookings/${bookingId}/cancel`;
      const rejectedCancellation = await request(ctx.origin, token, cancellationPath, { reason: sentinel });
      assert.equal(rejectedCancellation.status, 400);
      assert.deepEqual(await counts(), before);
      const cancellation = await request(ctx.origin, token, cancellationPath, { reason: "CUSTOMER_REQUEST" });
      assert.equal(cancellation.status, 200);
      assert.equal(cancellation.body.status, "CANCELLED");
      const cancelled = await host.dataSource.getRepository("ReserbaseBooking").findOneByOrFail({ ...where, bookingId });
      assert.equal(cancelled.status, "CANCELLED");
      assert.equal(cancelled.cancellationReason, "CUSTOMER_REQUEST");
      const cancelledRead = await request(ctx.origin, token, `/bookings/${bookingId}`);
      assert.equal(cancelledRead.status, 200);
      assert.equal(cancelledRead.body.cancellationReason, "CUSTOMER_REQUEST");
      const observed = [result, unsafe, rejectedCancellation, cancellation, cancelledRead];
      const requestIds = observed.map(({ requestId }) => requestId);
      const audits = await Promise.all(["ReserbaseAuditEntry", "ReserbaseSystemAuditEntry"].map((name) =>
        host.dataSource.getRepository(name).findBy(requestIds.map((requestId) => ({ requestId }))),
      ));
      assert(audits[0]!.some(({ requestId, action }) => requestId === result.requestId && action === "booking.created"));
      assert(audits[0]!.some(({ requestId, action }) => requestId === cancellation.requestId && action === "booking.cancelled"));
      const output = await privacyDiagnostics(ctx, observed);
      const captured = JSON.stringify([observed, read.body, persisted, cancelled, intake, audits, output]);
      assert(!/clinicalNotes|diagnosis|prescription|medicalRecord|REJECTED_FREE_TEXT_SENTINEL/iu.test(captured),
        "Clinical fields appeared in production booking data, raw audit entries or host output.");
      assert.deepEqual(jsonColumn(persisted.booking.metadata), {});
      assert.equal(intake.visitType, "INITIAL");
      assert.equal(persisted.booking.startAt.toISOString(), dates.startInstant);
      privacyEvidence = {
        auditRows: requestIds.map((requestId) => audits.flat().filter((audit) => audit.requestId === requestId).length),
        diagnosticOutcomes: observed.map(({ status }) => status),
      };
    }
    ctx.record({
      publicState: { status: read.body.status, startInstant: read.body.startInstant },
      persistedState: { practitioner, specialty, allocations: persisted.allocations.length, audited: true, ...privacyEvidence },
      locale: "en",
      timeZone: "UTC",
    });
  } finally {
    if (host.dataSource.isInitialized) await host.dataSource.destroy();
  }
}

export const releaseScenarios: readonly ReleaseScenarioCase[] = [
  ...clinicContention,
  ...["CL-01", "CL-02", "CL-03", "CL-04", "CL-05", "CL-06"].map((id) => ({ id, surface: "headless" as const, run: clinicScenario })),
  { id: "CL-07", surface: "contention", run: clinicScenario },
];
