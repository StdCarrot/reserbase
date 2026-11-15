import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { localDateTimeForInstant } from "@reserbase/core";

import {
  assertStage42CalDavClientProfiles,
  runAgentBrowserSmoke,
  STAGE_4_2_CALDAV_CLIENT_PROFILE_IDS,
  type ReleaseScenarioCase,
  type ReleaseScenarioContext,
} from "@reserbase/testing";

import {
  academyCatalog,
  academyEnd,
  academyOccurrenceId,
  academyRecurrenceId,
  academyStart,
} from "../src/catalog.js";
import { createAcademyProductionHost } from "../src/reserbase.js";
import { academyActors, seedAcademyCatalog, type AcademyActor } from "./academy-seed.js";
import { academyCommonContention } from "./academy-contention.js";
import { exerciseCompetingAcademySeries } from "./competing-series.js";
import { academySeriesCalendar } from "./series-calendar-evidence.js";

type JsonRecord = Record<string, unknown>;
type AcademyFixture = {
  readonly dates: readonly string[];
  readonly sessions: Readonly<Partial<Record<AcademyActor, string>>>;
};
type RequestOptions = {
  readonly actor?: AcademyActor;
  readonly method?: string;
  readonly body?: object;
  readonly expected?: number;
  readonly language?: string;
  readonly origin?: string;
  readonly idempotencyKey?: string;
};

const { organizationId, offeringId, scienceOfferingId, otherOfferingId, scopeNodeId } = academyCatalog;
const fixtureByCase = new WeakMap<ReleaseScenarioContext, AcademyFixture>();
const apiPath = "/api/reserbase/v1";
const sessionCookie = "__Host-reserbase_session";
const csrfCookie = "__Host-reserbase.csrf";

export async function prepareReleaseHost(context: ReleaseScenarioContext) {
  const host = createAcademyProductionHost(context.env);
  try {
    const dataSource = await host.migrateDataSource();
    const dates = await seedAcademyCatalog(dataSource);
    const sessions: Partial<Record<AcademyActor, string>> = {};
    for (const principalId of academyActors) {
      const session = await host.authAdapter.identity.issueSession({
        organizationId,
        principalId,
        permissionVersion: 0,
        expiresInSeconds: 900,
        source: "PASSWORD",
      });
      sessions[principalId] = session.token;
    }
    fixtureByCase.set(context, { dates, sessions });
  } finally {
    if (host.dataSource.isInitialized) await host.dataSource.destroy();
  }
}

export function academyFixture(context: ReleaseScenarioContext): AcademyFixture {
  const data = fixtureByCase.get(context);
  assert(data, "Academy fixture was not prepared");
  return data;
}

export function session(context: ReleaseScenarioContext, actor: AcademyActor): string {
  const value = academyFixture(context).sessions[actor];
  assert(value, "Academy session was not issued");
  return value;
}

export function academyContentionHeaders(context: ReleaseScenarioContext, actor: AcademyActor = "customer"): HeadersInit {
  const csrf = randomUUID();
  return {
    "x-organization-id": organizationId,
    "cookie": `${sessionCookie}=${session(context, actor)}; ${csrfCookie}=${csrf}`,
    "x-csrf-token": csrf,
    "origin": context.origin,
  };
}

async function request<T = JsonRecord>(
  context: ReleaseScenarioContext,
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const {
    actor = "customer", method = "GET", body, expected = 200, language,
    origin = context.origin, idempotencyKey = randomUUID(),
  } = options;
  const response = await fetch(`${origin}${apiPath}${path}`, {
    method,
    headers: {
      "accept": "application/json",
      "content-type": "application/json",
      ...academyContentionHeaders(context, actor),
      origin,
      ...(method === "GET" || path === "/credentials/caldav" ? {} : { "idempotency-key": idempotencyKey }),
      ...(language === undefined ? {} : { "accept-language": language }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const value = response.status === 204 ? undefined : await response.json();
  assert.equal(response.status, expected, `${method} ${path}: ${JSON.stringify(value)}`);
  return value as T;
}

async function rows(
  context: ReleaseScenarioContext,
  entityName: string,
  where: JsonRecord = {},
) {
  const host = createAcademyProductionHost(context.env);
  try {
    const dataSource = await host.initializeDataSource();
    return await dataSource.getRepository(entityName).findBy({ ...where, organizationId });
  } finally {
    if (host.dataSource.isInitialized) await host.dataSource.destroy();
  }
}

async function interact(
  context: ReleaseScenarioContext,
  values: Readonly<Record<string, string>>,
  expected: string,
  actor: AcademyActor = "customer",
  language = "en",
  heading?: string,
) {
  assert.equal(context.surface, "browser");
  const token = session(context, actor);
  const csrf = randomUUID();
  const cookies = (name: string, value: string, httpOnly: boolean) => [
    "cookies", "set", name, value, "--url", context.origin, "--secure", "--path", "/",
    ...(httpOnly ? ["--httpOnly"] : []),
  ];
  await runAgentBrowserSmoke({
    origin: context.origin,
    expectedSnapshotText: expected,
    sessionPrefix: `reserbase-academy-${context.id.toLowerCase()}`,
    sensitiveValues: [token, csrf],
    interactionCommands: [
      cookies(sessionCookie, token, true),
      cookies(csrfCookie, csrf, false),
      ["set", "headers", JSON.stringify({ "Accept-Language": language })],
      ["reload"],
      ["wait", "form button[type=submit]:not([disabled])"],
      ...(heading === undefined ? [] : [["wait", "--text", heading]]),
      ["eval", `(() => {
        const fields = ${JSON.stringify(values)};
        for (const [name, value] of Object.entries(fields)) {
          document.querySelector('[name="' + name + '"]').value = value;
        }
        document.querySelector("form button[type=submit]").click();
      })()`],
      ["wait", "--text", expected],
    ],
  });
}

function enrollment(occurrenceId: string, targetOffering: string = offeringId, partySize = 1) {
  return {
    serviceOfferingId: targetOffering,
    requestedTime: { kind: "FIXED_OCCURRENCE", occurrenceId },
    partySize,
    participantIds: [],
    resourceSelections: [],
  };
}

export function academySeriesPayload(dates: readonly string[]) {
  return {
    serviceOfferingId: offeringId,
    firstLocalDate: dates[0],
    localStartTime: "10:00",
    durationMinutes: 60,
    timeZone: "UTC",
    recurrence: {
      frequency: "WEEKLY", intervalWeeks: 1, byWeekday: [1],
      boundary: { kind: "COUNT", count: 3 },
    },
    exclusionRecurrenceIds: [],
    occurrenceIds: [0, 1, 2].map(academyOccurrenceId),
    partySize: 1,
    participantIds: [],
    resourceSelections: [],
  };
}

async function readAvailability(context: ReleaseScenarioContext, date: string) {
  const query = new URLSearchParams({
    serviceOfferingId: offeringId,
    durationMinutes: "60",
    startLocalDate: date,
    endLocalDate: date,
  });
  return request<readonly JsonRecord[]>(context, `/availability?${query}`);
}

async function verifyBooking(context: ReleaseScenarioContext, expectedOccurrence: string) {
  const persisted = await rows(context, "ReserbaseBooking", { occurrenceId: expectedOccurrence });
  const row = persisted[0];
  assert(row, "Expected committed enrollment");
  const publicState = await request(context, `/bookings/${row.bookingId}`);
  assert.equal(publicState.occurrenceId, expectedOccurrence);
  assert.equal(publicState.serviceOfferingId, offeringId);
  assert.equal(publicState.status, "CONFIRMED");
  assert.equal(row.status, "CONFIRMED");
  return { publicState, persistedState: persisted.map(({ bookingId, occurrenceId, status }) => ({ bookingId, occurrenceId, status })) };
}

async function enrollOne(context: ReleaseScenarioContext) {
  const browser = context.surface === "browser";
  const first = academyOccurrenceId(0);
  if (browser) {
    await interact(context, { operation: "book", occurrence: first }, "CONFIRMED");
    await interact(context, { operation: "book", offering: scienceOfferingId, occurrence: first }, "TENANT_RECORD_NOT_FOUND");
    await interact(context, { operation: "book", offering: otherOfferingId, occurrence: "other-occurrence" }, "TENANT_RECORD_NOT_FOUND");
  } else {
    await request(context, "/bookings", { method: "POST", body: enrollment(first), expected: 201 });
    for (const [offering, occurrence] of [[scienceOfferingId, first], [otherOfferingId, "other-occurrence"]] as const) {
      const denial = await request(context, "/bookings", {
        method: "POST", body: enrollment(occurrence, offering), expected: 404,
      });
      assert.equal(denial.code, "TENANT_RECORD_NOT_FOUND");
    }
  }
  const counts = await rows(context, "ReserbaseBooking");
  assert.equal(counts.length, 1);
  context.record(await verifyBooking(context, first));
}

async function assertSeries(context: ReleaseScenarioContext, dates: readonly string[]) {
  const [series] = await rows(context, "ReserbaseBookingSeries");
  assert(series, "No persisted series");
  const seriesId = String(series.bookingSeriesId);
  const publicState = await request(context, `/booking-series/${seriesId}`);
  assert.equal(publicState.bookingSeriesId, seriesId);
  const bookings = await rows(context, "ReserbaseBooking", { bookingSeriesId: seriesId });
  const recurrenceIds = bookings.map(({ recurrenceId }) => recurrenceId).sort();
  assert.deepEqual(recurrenceIds, dates.slice(0, 3).map(academyRecurrenceId));
  const allocations = await rows(context, "ReserbaseBookingAllocation");
  assert.equal(allocations.length, 6);
  return { publicState, persistedState: { seriesId, recurrenceIds, allocationCount: allocations.length } };
}

async function weeklySeries(context: ReleaseScenarioContext) {
  const { dates } = academyFixture(context);
  const input = academySeriesPayload(dates);
  if (context.surface === "browser") {
    await interact(context, {
      operation: "series", date: dates[0]!, occurrence: input.occurrenceIds.join(","),
    }, "bookingSeriesId");
  } else {
    await request(context, "/booking-series", { method: "POST", body: input, expected: 201 });
  }
  const before = await assertSeries(context, dates);
  const conflict = await request(context, "/booking-series", {
    method: "POST", body: { ...input, partySize: 2 }, expected: 409, actor: "oldest",
  });
  assert(["OCCURRENCE_CAPACITY_CONFLICT", "INVENTORY_CAPACITY_CONFLICT"].includes(String(conflict.code)));
  const after = await assertSeries(context, dates);
  assert.deepEqual(after, before);
  assert.equal((await rows(context, "ReserbaseBookingSeries")).length, 1);
  context.record(after);
}

async function scheduleChanges(context: ReleaseScenarioContext) {
  const { dates } = academyFixture(context);
  const closedId = academyOccurrenceId(0);
  const movedId = academyOccurrenceId(1);
  const destination = dates[4]!;
  assert((await readAvailability(context, dates[0]!)).some(({ occurrenceId }) => occurrenceId === closedId));
  assert((await readAvailability(context, dates[1]!)).some(({ occurrenceId }) => occurrenceId === movedId));
  const booking = await request(context, "/bookings", {
    method: "POST", body: enrollment(closedId), expected: 201,
  });
  if (context.surface === "browser") {
    await interact(context, { operation: "close", occurrence: closedId }, "Class closed", "manager");
    await interact(context, { operation: "move", occurrence: movedId, date: destination }, academyStart(destination), "manager");
  } else {
    await request(context, `/occurrences/${closedId}`, { method: "DELETE", actor: "manager", expected: 204 });
    await request(context, `/occurrences/${movedId}`, {
      method: "PATCH", actor: "manager",
      body: {
        serviceOfferingId: offeringId, scopeNodeId, timeZone: "UTC",
        startInstant: academyStart(destination), endInstant: academyEnd(destination),
        capacityState: "FINITE", capacity: 2,
      },
    });
  }
  const original = await request(context, `/bookings/${booking.bookingId}`);
  assert.equal(original.startInstant, academyStart(dates[0]!));
  assert.equal(original.occurrenceId, closedId);
  const previousStarts = await readAvailability(context, dates[1]!);
  const movedStarts = await readAvailability(context, destination);
  assert.equal((await readAvailability(context, dates[0]!)).length, 0);
  assert(!previousStarts.some(({ occurrenceId }) => occurrenceId === movedId));
  assert(movedStarts.some(({ occurrenceId, startInstant }) => occurrenceId === movedId && startInstant === academyStart(destination)));
  const [closed] = await rows(context, "ReserbaseOccurrence", { occurrenceId: closedId });
  const [moved] = await rows(context, "ReserbaseOccurrence", { occurrenceId: movedId });
  assert.equal(closed?.state, "CLOSED");
  assert.equal(moved?.startAt.toISOString(), academyStart(destination));
  assert.equal(closed?.reservedQuantity, 1);
  assert.equal(moved?.reservedQuantity, 0);
  if (context.surface === "browser") {
    await interact(context, {
      operation: "reschedule", occurrence: movedId, booking: String(booking.bookingId),
    }, academyStart(destination), "customer");
  } else {
    await request(context, `/bookings/${booking.bookingId}/reschedule`, {
      method: "POST", actor: "customer",
      body: { requestedTime: { kind: "FIXED_OCCURRENCE", occurrenceId: movedId }, resourceSelections: [] },
    });
  }
  const migratedBooking = await request(context, `/bookings/${booking.bookingId}`);
  assert.equal(migratedBooking.bookingId, booking.bookingId);
  assert.equal(migratedBooking.occurrenceId, movedId);
  assert.equal(migratedBooking.startInstant, academyStart(destination));
  const [migrated] = await rows(context, "ReserbaseBooking", { bookingId: booking.bookingId });
  assert.equal(migrated?.occurrenceId, movedId);
  assert.equal(migrated?.startAt.toISOString(), academyStart(destination));
  const [originalOccurrence] = await rows(context, "ReserbaseOccurrence", { occurrenceId: closedId });
  const [newOccurrence] = await rows(context, "ReserbaseOccurrence", { occurrenceId: movedId });
  assert.equal(originalOccurrence?.reservedQuantity, 0);
  assert.equal(newOccurrence?.reservedQuantity, 1);
  context.record({
    publicState: { original, previousStarts, movedStarts, migratedBooking },
    persistedState: {
      closed: originalOccurrence.state,
      moved: newOccurrence.startAt.toISOString(),
      migratedBookingOccurrence: migrated.occurrenceId,
      oldReserved: originalOccurrence.reservedQuantity,
      newReserved: newOccurrence.reservedQuantity,
    },
  });
}

async function runWaitlistPromotion(context: ReleaseScenarioContext) {
  const host = createAcademyProductionHost(context.env);
  try {
    await host.initializeDataSource();
    const jobs = host.server.jobExecution;
    assert(jobs);
    const workers = context.surface === "contention" ? 2 : 1;
    const outcomes = await Promise.all(Array.from({ length: workers }, () => jobs.runOnce({
      kind: "DELIVERY_OUTBOX", jobId: "delivery.waitlist-promotion",
      batchSize: 10, attemptLimit: 2, deadlineMilliseconds: 5_000,
      leaseDurationSeconds: 10, leaseOwner: `academy-${randomUUID()}`,
    })));
    const attempts = await host.dataSource.getRepository("ReserbaseOutboxAttempt").find();
    let succeeded = 0;
    for (const result of outcomes) {
      assert(result.kind === "DELIVERY_OUTBOX");
      assert.equal(result.retried + result.deadLettered, 0, JSON.stringify({
        result, attempts: attempts.map(({ classification, errorCode }) => ({ classification, errorCode })),
      }));
      succeeded += result.succeeded;
    }
    assert.equal(succeeded, 1);
  } finally {
    if (host.dataSource.isInitialized) await host.dataSource.destroy();
  }
}

async function fifoWaitlist(context: ReleaseScenarioContext) {
  const occurrenceId = academyOccurrenceId(0);
  const booking = await request(context, "/bookings", {
    method: "POST", body: enrollment(occurrenceId, offeringId, 2), expected: 201,
  });
  const denied = await request(context, "/bookings", {
    method: "POST", body: enrollment(occurrenceId), expected: 409, actor: "oldest",
  });
  assert(["OCCURRENCE_CAPACITY_CONFLICT", "INVENTORY_CAPACITY_CONFLICT"].includes(String(denied.code)));
  const waitlist = {
    target: {
      kind: "FIXED_OCCURRENCE", occurrenceId, serviceOfferingId: offeringId,
      scopeNodeId, bookingSeriesId: null, recurrenceId: null, capacityState: "FINITE",
    },
    quantity: 1,
    promotionPolicy: "FIFO_HOLD",
  };
  if (context.surface === "browser") {
    await interact(context, { operation: "join", occurrence: occurrenceId }, "WAITING", "oldest");
    await interact(context, { operation: "join", occurrence: occurrenceId }, "WAITING", "newest");
    await interact(context, { operation: "cancel", booking: String(booking.bookingId) }, "CANCELLED");
  } else {
    await request(context, "/waitlist", { method: "POST", body: waitlist, expected: 201, actor: "oldest" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await request(context, "/waitlist", { method: "POST", body: waitlist, expected: 201, actor: "newest" });
    const cancellationOrigins = context.surface === "contention" ? context.origins : [context.origin];
    const cancellationKey = randomUUID();
    const cancellations = await Promise.all(cancellationOrigins.map((origin) => (
      request(context, `/bookings/${booking.bookingId}/cancel`, {
        origin, idempotencyKey: cancellationKey, method: "POST", body: { reason: null },
      })
    )));
    for (const cancellation of cancellations) {
      assert.equal(cancellation.bookingId, booking.bookingId);
      assert.equal(cancellation.status, "CANCELLED");
    }
  }

  await runWaitlistPromotion(context);
  const persisted = await rows(context, "ReserbaseWaitlistEntry");
  const publicState = await Promise.all((["oldest", "newest"] as const).map(async (actor) => {
    const row = persisted.find(({ createdByPrincipalId }) => createdByPrincipalId === actor);
    assert(row, "Expected committed waitlist entry");
    return request(context, `/waitlist/${row.waitlistEntryId}`, { actor });
  }));
  assert.equal(publicState[0]?.state, "OFFERED");
  assert.equal(publicState[1]?.state, "WAITING");
  const [occurrence] = await rows(context, "ReserbaseOccurrence", { occurrenceId });
  assert.equal(occurrence?.reservedQuantity, 1);
  context.record({
    publicState,
    persistedState: {
      occurrenceId,
      reservedQuantity: occurrence.reservedQuantity,
      waitlistStates: persisted.map(({ createdByPrincipalId, state }) => ({ createdByPrincipalId, state })),
    },
  });
}

async function seriesEdits(context: ReleaseScenarioContext) {
  const { dates } = academyFixture(context);
  const edits = ["edit", "forward", "whole"] as const;
  const observations = [];
  const credentials = context.surface === "protocol"
    ? await request<Readonly<{ secret: string }>>(context, "/credentials/caldav", {
        method: "POST", body: { label: "Academy series view" }, expected: 201,
      })
    : undefined;
  const calendar = credentials === undefined ? undefined : academySeriesCalendar(context.origin, credentials.secret);
  for (const [index, operation] of edits.entries()) {
    const offset = index * 3;
    const localDates = dates.slice(offset, offset + 3);
    const labSelection = (targetId: string) => [{
      requirementId: academyCatalog.labRoomRequirementId, targetKind: "RESOURCE", targetId,
    }];
    const original = await request(context, "/booking-series", {
      method: "POST", expected: 201,
      body: {
        ...academySeriesPayload(localDates),
        ...(operation === "whole" ? {
          serviceOfferingId: academyCatalog.labOfferingId,
          occurrenceIds: ["lab-occurrence-1", "lab-occurrence-2", "lab-occurrence-3"],
          resourceSelections: labSelection(academyCatalog.originalLabRoomId),
        } : {
          occurrenceIds: [offset, offset + 1, offset + 2].map(academyOccurrenceId),
        }),
      },
    });
    const seriesId = String(original.bookingSeriesId);
    const initialProjection = await calendar?.get(seriesId);
    if (initialProjection !== undefined) assert.equal(initialProjection.sequence, 0);
    const selectedRecurrenceId = academyRecurrenceId(localDates[1]!);
    const replacementId = academyOccurrenceId(9);
    const [suffix, body] = ({
      edit: ["occurrence", {
        selectedRecurrenceId,
        replacement: { kind: "FIXED_OCCURRENCE", occurrenceId: replacementId },
        resourceSelections: [],
      }],
      forward: ["split-forward", { selectedRecurrenceId }],
      whole: ["whole", { durationMinutes: 60, resourceSelections: labSelection(academyCatalog.replacementLabRoomId) }],
    } as const)[operation];
    if (context.surface === "browser") {
      await interact(context, {
        operation, series: seriesId, recurrence: selectedRecurrenceId,
        occurrence: replacementId, quantity: "60", resource: academyCatalog.replacementLabRoomId,
      }, "bookingSeriesId", operation === "whole" ? "manager" : "customer");
    } else {
      await request(context, `/booking-series/${seriesId}/${suffix}`, {
        method: "POST", body, actor: operation === "whole" ? "manager" : "customer",
      });
    }
    const publicState = await request(context, `/booking-series/${seriesId}`);
    const bookings = await rows(context, "ReserbaseBooking");
    const seriesBookings = bookings.filter(({ recurrenceId, status }) => (
      original.recurrenceIds instanceof Array
      && original.recurrenceIds.includes(recurrenceId)
      && ["CONFIRMED", "APPROVED"].includes(String(status))
    ));
    assert.deepEqual(seriesBookings.map(({ recurrenceId }) => recurrenceId).sort(),
      localDates.map(academyRecurrenceId));
    if (operation === "edit") {
      const changed = seriesBookings.find(({ recurrenceId }) => recurrenceId === selectedRecurrenceId);
      assert.equal(changed?.occurrenceId, replacementId);
      const override = await rows(context, "ReserbaseBookingOccurrenceOverride", { bookingSeriesId: seriesId });
      assert.equal(override.length, 1);
    } else if (operation === "forward") {
      assert.equal(seriesBookings.filter(({ bookingSeriesId }) => bookingSeriesId === seriesId).length, 1);
      assert.equal(new Set(seriesBookings.map(({ bookingSeriesId }) => bookingSeriesId)).size, 2);
    } else {
      for (const { bookingId } of seriesBookings) {
        const allocations = await rows(context, "ReserbaseBookingAllocation", { bookingId });
        assert.deepEqual(allocations.map(({ targetId }) => targetId), [academyCatalog.replacementLabRoomId]);
      }
      assert(seriesBookings.every(({ startAt, endAt }) => endAt.getTime() - startAt.getTime() === 60 * 60_000));
    }
    let projection;
    if (calendar !== undefined && initialProjection !== undefined) {
      const current = await calendar.get(seriesId);
      assert.equal(current.uid, initialProjection.uid);
      if (operation !== "whole") {
        assert(current.sequence > initialProjection.sequence);
        assert.notEqual(current.etag, initialProjection.etag);
      } else {
        assert(current.sequence >= initialProjection.sequence);
      }
      if (operation === "edit") {
        assert.match(current.content, /RECURRENCE-ID[^:\r\n]*:[^\r\n]*T100000/u);
        assert(current.content.includes(dates[9]!.replaceAll("-", "") + "T100000"));
        await calendar.report([seriesId]);
      } else if (operation === "forward") {
        const forwardId = String(seriesBookings.find(({ bookingSeriesId }) => bookingSeriesId !== seriesId)?.bookingSeriesId);
        const forward = await calendar.get(forwardId);
        assert.notEqual(forward.uid, current.uid);
        await calendar.report([seriesId, forwardId]);
      } else {
        assert.match(current.content, /DTEND[^:\r\n]*:[^\r\n]*T110000/u);
        await calendar.rejectWrite(seriesId);
      }
      projection = { uid: current.uid, sequence: current.sequence };
    }
    observations.push({
      operation,
      publicState: { series: publicState, ...(projection === undefined ? {} : { projection }) },
      persisted: seriesBookings.map(({ bookingSeriesId, recurrenceId, occurrenceId }) => ({
        bookingSeriesId, recurrenceId, occurrenceId,
      })),
    });
  }
  return observations;
}

async function editEvidence(context: ReleaseScenarioContext) {
  const observations = await seriesEdits(context);
  context.record({
    publicState: observations.map(({ operation, publicState }) => ({ operation, publicState })),
    persistedState: observations.map(({ operation, persisted }) => ({ operation, persisted })),
  });
}

function nextSunday(month: number, ordinal: number, reference: Date) {
  function forYear(year: number) {
    const result = new Date(Date.UTC(year, month, 1));
    result.setUTCDate(1 + (7 - result.getUTCDay()) % 7 + (ordinal - 1) * 7);
    return result;
  }
  let date = forYear(reference.getUTCFullYear());
  if (date.getTime() <= reference.getTime()) date = forYear(reference.getUTCFullYear() + 1);
  return date.toISOString().slice(0, 10);
}

async function daylightSaving(context: ReleaseScenarioContext) {
  const timeZone = "America/New_York";
  const timeZonePolicy = (value: string) => request(context, "/policies/override", {
    method: "PUT", actor: "administrator",
    body: { ownerKind: "SCOPE", ownerId: scopeNodeId, policyKey: "timeZone", value: { state: "VALUE", value } },
  });
  const resolvedPolicy = () => request(context, `/policies/resolved?policyKey=timeZone&scopeNodeId=${scopeNodeId}`, {
    actor: "administrator",
  });
  function assertScopeTimeZone(resolved: JsonRecord, expected: string) {
    assert.equal(resolved.state, "VALUE");
    assert.equal(resolved.value, expected);
    assert.deepEqual(resolved.source, { ownerKind: "SCOPE", ownerId: scopeNodeId });
  }
  await timeZonePolicy(timeZone);
  assertScopeTimeZone(await resolvedPolicy(), timeZone);
  const serviceOfferingId = "academy-dst";
  const slotSearch = async (date: string) => request<readonly JsonRecord[]>(context, `/availability?${new URLSearchParams({
    serviceOfferingId, startLocalDate: date, endLocalDate: date, durationMinutes: "30",
  })}`);
  const now = new Date();
  const spring = nextSunday(2, 2, now);
  const autumn = nextSunday(10, 1, now);
  const localTime = (slot: JsonRecord) => localDateTimeForInstant({
    instant: String(slot.startInstant), timeZone,
  }).localTime;
  const springSlots = await slotSearch(spring);
  assert(springSlots.some((slot) => localTime(slot) === "01:30"));
  assert(!springSlots.some((slot) => localTime(slot).startsWith("02:")));
  assert(springSlots.some((slot) => localTime(slot) === "03:00"));
  const autumnSlots = await slotSearch(autumn);
  assert.deepEqual(autumnSlots.filter((slot) => localTime(slot) === "01:30").map(({ startInstant }) => startInstant),
    [`${autumn}T05:30:00.000Z`, `${autumn}T06:30:00.000Z`]);
  const midnight = autumnSlots.find((slot) => localTime(slot) === "00:00");
  assert(midnight, "Expected midnight slot before the fall transition");
  const booked = await request(context, "/bookings", { method: "POST", expected: 201, body: {
    serviceOfferingId,
    requestedTime: {
      kind: "ON_DEMAND", timeZone,
      startInstant: midnight.startInstant, endInstant: midnight.endInstant,
    },
    partySize: 1, participantIds: [], resourceSelections: [],
  } });
  await timeZonePolicy("UTC");
  const resolved = await resolvedPolicy();
  assertScopeTimeZone(resolved, "UTC");
  const publicBooking = await request(context, `/bookings/${booked.bookingId}`);
  assert.equal(publicBooking.startInstant, midnight.startInstant);
  assert.equal(publicBooking.endInstant, midnight.endInstant);
  assert.equal(publicBooking.timeZone, timeZone);
  const guards = await rows(context, "ReserbaseInventoryGuard", { targetKind: "RESOURCE", targetId: "academy-dst-room" });
  const previous = new Date(`${autumn}T00:00:00.000Z`);
  previous.setUTCDate(previous.getUTCDate() - 1);
  const localDates = guards.map(({ localDate }) => localDate).sort();
  assert.deepEqual(localDates, [previous.toISOString().slice(0, 10), autumn]);
  context.record({
    publicState: { publicBooking, resolved, springSlots, autumnSlots },
    persistedState: { localDates },
    timeZone,
  });
}

const expectedLabels = {
  en: "Academy enrollment",
  ko: "아카데미 수강 신청",
  ja: "アカデミー受講申込",
  de: "Akademieanmeldung",
  fr: "Inscription à l’académie",
  zz: "アカデミー受講申込",
} as const;

async function localizedEnrollment(context: ReleaseScenarioContext) {
  const occurrenceId = academyOccurrenceId(0);
  for (const [locale, heading] of Object.entries(expectedLabels)) {
    const page = await fetch(context.origin, { headers: { "accept-language": locale } });
    assert((await page.text()).includes(heading), `Academy label for ${locale} was not rendered`);
    if (context.surface === "browser") {
      await interact(context, {
        operation: "book", offering: scienceOfferingId, occurrence: occurrenceId,
      }, "TENANT_RECORD_NOT_FOUND", "customer", locale, heading);
    } else {
      const denial = await request(context, "/bookings", {
        method: "POST", body: enrollment(occurrenceId, scienceOfferingId), expected: 404, language: locale,
      });
      assert.equal(denial.code, "TENANT_RECORD_NOT_FOUND");
    }
  }
  const bookings = await rows(context, "ReserbaseBooking");
  assert.equal(bookings.length, 0);
  context.record({
    publicState: { localizedHeadings: expectedLabels, errorCode: "TENANT_RECORD_NOT_FOUND" },
    persistedState: { bookingCount: bookings.length },
    locale: academyCatalog.defaultLocale,
  });
}

const profileRoot = new URL("../../../packages/caldav/test/fixtures/client-profiles/", import.meta.url);

async function loadCalendarProfiles() {
  const read = async (filename: string) => JSON.parse(await readFile(new URL(filename, profileRoot), "utf8"));
  const manifest = await read("manifest.json");
  const requestBodies = Object.fromEntries(await Promise.all(
    STAGE_4_2_CALDAV_CLIENT_PROFILE_IDS.map(async (id) => [id, await read(`${id}/request-bodies.json`)]),
  ));
  return assertStage42CalDavClientProfiles({ manifest, requestBodies });
}

async function replayCalendarProfiles(context: ReleaseScenarioContext) {
  const profiles = await loadCalendarProfiles();
  const [date] = academyFixture(context).dates;
  assert(date);
  const runtimeDate = date.replaceAll("-", "");
  const publicState = [];
  const persistedState = [];
  for (const [index, profile] of profiles.entries()) {
    const principal = (["customer", "oldest", "newest"] as const)[index]!;
    const issued = await request<Readonly<{ secret: string }>>(context, "/credentials/caldav", {
      actor: principal, method: "POST", body: { label: "Academy calendar profile" }, expected: 201,
    });
    assert(issued.secret.length > 0);
    const collectionHref = `/reserbase/dav/calendars/${principal}/bookings/`;
    const contextValues: Record<string, string> = {
      basePath: "/reserbase/dav",
      credential: Buffer.from(`${organizationId}/${principal}:${issued.secret}`).toString("base64"),
      collectionHref,
      objectHref: `${collectionHref}profile-booking.ics`,
      homeHref: `/reserbase/dav/calendars/${principal}/`,
      origin: context.origin,
      principalHref: `/reserbase/dav/principals/${principal}/`,
      syncToken: "",
      etag: "",
    };
    const render = (value: string) => value
      .replace(/\{\{([^}]+)\}\}/gu, (_token, key: string) => {
        const replacement = contextValues[key];
        assert(replacement !== undefined, `Unknown calendar profile template ${key}`);
        return replacement;
      })
      .replaceAll("20260801", runtimeDate)
      .replaceAll("2026-08-01", date);
    let bookingId: string | undefined;
    let originalObject: string | undefined;
    const statuses: { requestId: string; status: number }[] = [];
    for (const observation of profile.requests) {
      const headers = Object.fromEntries(Object.entries(observation.headers).map(
        ([name, value]) => [name, render(value)],
      ));
      const response = await fetch(`${context.origin}${render(observation.path)}`, {
        method: observation.method,
        headers,
        ...(observation.body === null ? {} : { body: render(observation.body) }),
        redirect: "manual",
      });
      const body = await response.text();
      assert.equal(response.status, observation.status, `${profile.profileId} ${observation.id}`);
      for (const { name, pattern } of observation.responseHeaders) {
        const header = response.headers.get(name);
        assert(header !== null, `${observation.id} omitted ${name}`);
        assert.match(name === "location" ? new URL(header, context.origin).href : header, new RegExp(render(pattern), "u"));
      }
      for (const expected of observation.bodyIncludes) {
        assert(body.includes(render(expected)), `${observation.id} missed its approved body assertion`);
      }
      const operation = observation.operation;
      if (operation === "create" || operation === "update") {
        const etag = response.headers.get("etag");
        assert(etag);
        if (operation === "update") assert.notEqual(etag, contextValues.etag);
        contextValues.etag = etag;
        const [object] = await rows(context, "ReserbaseCalendarObject", {
          principalId: principal,
          href: contextValues.objectHref,
        });
        assert(object, "Expected committed calendar object");
        if (operation === "create") {
          bookingId = String(object.bookingId);
          originalObject = String(object.content);
        }
        assert.equal(object.bookingId, bookingId);
        assert.equal(object.uid, "profile-booking@example.invalid");
        const booking = await request(context, `/bookings/${bookingId}`, { actor: principal });
        assert.equal(booking.serviceOfferingId, "offering-1");
        assert.equal(booking.startInstant, `${date}T${operation === "create" ? "09" : "11"}:00:00.000Z`);
      } else if (operation === "update-stale") {
        const [object] = await rows(context, "ReserbaseCalendarObject", {
          principalId: principal,
          href: contextValues.objectHref,
        });
        assert.equal(object?.bookingId, bookingId);
        assert.equal(object?.etag, contextValues.etag);
        assert.equal(String(object?.content), originalObject);
        const [booking] = await rows(context, "ReserbaseBooking", { bookingId });
        assert.equal(booking?.startAt.toISOString(), `${date}T09:00:00.000Z`);
        assert.equal(booking?.endAt.toISOString(), `${date}T10:00:00.000Z`);
        assert.equal(booking?.status, "CONFIRMED");
      } else if (operation.startsWith("sync-")) {
        const nextToken = /<(?:[A-Za-z][\w.-]*:)?sync-token(?:\s[^>]*)?>([^<]+)</u.exec(body)?.[1];
        assert(nextToken);
        contextValues.syncToken = nextToken;
      } else if (operation === "delete") {
        assert.equal((await rows(context, "ReserbaseCalendarObject", {
          principalId: principal,
          href: contextValues.objectHref,
        })).length, 0);
        const booking = await request(context, `/bookings/${bookingId}`, { actor: principal });
        assert.equal(booking.status, "CANCELLED");
      }
      statuses.push({ requestId: observation.id, status: response.status });
    }
    assert(bookingId);
    const [booking] = await rows(context, "ReserbaseBooking", { bookingId });
    assert.equal(booking?.status, "CANCELLED");
    publicState.push({ profileId: profile.profileId, profileDigest: profile.profileDigest, statuses });
    persistedState.push({ bookingId, status: booking.status, serviceOfferingId: booking.serviceOfferingId });
  }
  const series = await seriesEdits(context);
  context.record({
    publicState: { profiles: publicState, series: series.map(({ operation, publicState }) => ({ operation, publicState })) },
    persistedState: { profiles: persistedState, series: series.map(({ operation, persisted }) => ({ operation, persisted })) },
    timeZone: "UTC",
  });
}

export const releaseScenarios: readonly ReleaseScenarioCase[] = [
  ...academyCommonContention,
  { id: "AC-01", surface: "headless", run: enrollOne },
  { id: "AC-01", surface: "browser", run: enrollOne },
  { id: "AC-02", surface: "headless", run: weeklySeries },
  { id: "AC-02", surface: "browser", run: weeklySeries },
  { id: "AC-03", surface: "headless", run: scheduleChanges },
  { id: "AC-03", surface: "browser", run: scheduleChanges },
  { id: "AC-04", surface: "headless", run: fifoWaitlist },
  { id: "AC-04", surface: "browser", run: fifoWaitlist },
  { id: "AC-04", surface: "contention", run: fifoWaitlist },
  { id: "AC-05", surface: "headless", run: editEvidence },
  { id: "AC-05", surface: "browser", run: editEvidence },
  { id: "AC-05", surface: "protocol", run: editEvidence },
  {
    id: "AC-06",
    surface: "contention",
    run: (context) => exerciseCompetingAcademySeries(context, academyFixture(context).dates, [
      academyContentionHeaders(context, "customer"), academyContentionHeaders(context, "oldest"),
    ]),
  },
  { id: "CX-03", surface: "headless", run: daylightSaving },
  { id: "CX-07", surface: "headless", run: localizedEnrollment },
  { id: "CX-07", surface: "browser", run: localizedEnrollment },
  { id: "CX-08", surface: "protocol", run: replayCalendarProfiles },
];
