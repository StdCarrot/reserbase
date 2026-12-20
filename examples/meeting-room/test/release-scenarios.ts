import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

import { localDateTimeForInstant, resolveLocalDateTime, type AvailabilitySlot } from "@reserbase/core";
import type { ReleaseScenarioCase, ReleaseScenarioContext } from "@reserbase/testing";

import { createMeetingRoomHost } from "../src/reserbase.ts";
import {
  meetingRoomDate,
  meetingRoomIds as id,
  meetingRoomSchedule,
  meetingRoomTimeZone as timeZone,
  seedMeetingRoom,
} from "../src/release-fixture.ts";
import { fillMeetingRoomForm, withBrowserCleanup } from "./browser-harness.ts";
import { prepareMeetingRoomIdentity, runMeetingRoomIdentity } from "./identity-release.ts";

import { meetingRoomContention } from "./release-contention.ts";

const policyKey = "cancellationCutoffMinutes";
const csrf = "meeting-room-acceptance-csrf";
type Host = ReturnType<typeof createMeetingRoomHost>;
type Row = Record<string, any>;
type Actors = Record<string, string>;
export const api = "/api/reserbase/v1";

export function meetingRoomTime(localDate: string, localTime: string, minutes = 30) {
  const [startInstant] = resolveLocalDateTime({ localDate, localTime, timeZone });
  assert(startInstant, "The seeded local start must be unambiguous and available");
  return {
    startInstant,
    endInstant: new Date(Date.parse(startInstant) + minutes * 60_000).toISOString(),
  };
}

export function meetingRoomBooking(
  date: string,
  time: string,
  minutes = 30,
  offering: string = id.offering,
  target: string = id.room,
  partySize = 1,
) {
  return {
    serviceOfferingId: offering,
    requestedTime: { kind: "ON_DEMAND", timeZone, ...meetingRoomTime(date, time, minutes) },
    partySize,
    participantIds: [],
    resourceSelections: [{ requirementId: `${offering}-room`, targetKind: "RESOURCE", targetId: target }],
  };
}

export async function issueMeetingRoomSession(host: Host, principalId: string, organizationId: string = id.organization) {
  return (await host.authAdapter.identity.issueSession({
    principalId, organizationId, permissionVersion: 0, expiresInSeconds: 1_800, source: "PASSWORD",
  })).token;
}

export function cookieHeaders(token: string, origin?: string): Record<string, string> {
  return {
    cookie: `__Host-reserbase_session=${token}; __Host-reserbase.csrf=${csrf}`,
    "x-csrf-token": csrf,
    ...(origin === undefined ? {} : { origin }),
  };
}

function http(origin: string) {
  return async <T = Row>(token: string, path: string, status: number, input?: {
    method?: string;
    body: unknown;
    key?: string;
  }): Promise<T> => {
    const response = await fetch(origin + api + path, {
      method: input?.method ?? (input === undefined ? "GET" : "POST"),
      headers: {
        ...cookieHeaders(token, origin),
        connection: "close",
        ...(input === undefined ? {} : {
          "content-type": "application/json", "idempotency-key": input.key ?? randomUUID(),
        }),
      },
      ...(input === undefined ? {} : { body: JSON.stringify(input.body) }),
      signal: AbortSignal.timeout(15_000),
    });
    const result: unknown = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result as T;
  };
}

async function counts(host: Host) {
  const where = { organizationId: id.organization };
  const tables = ["ReserbaseBooking", "ReserbaseBookingAllocation", "ReserbaseAuditEntry", "ReserbaseOutboxRecord"];
  const [bookings, allocations, audits, outbox] = await Promise.all(
    tables.map((table) => host.dataSource.getRepository(table).countBy(where)),
  );
  return { bookings, allocations, audits, outbox };
}

function availability(
  request: ReturnType<typeof http>,
  actor: string,
  date: string,
  offering: string = id.offering,
  duration = 30,
  displayTimeZone = timeZone,
) {
  return request<AvailabilitySlot[]>(actor, "/availability?" + new URLSearchParams({
    serviceOfferingId: offering, startLocalDate: date, endLocalDate: date,
    durationMinutes: String(duration), displayTimeZone,
  }), 200);
}

function policyRead(request: ReturnType<typeof http>, actor: string, localOwnerKind: string, localOwnerId: string) {
  return request(actor, "/policies/resolved?" + new URLSearchParams({
    policyKey, localOwnerKind, localOwnerId,
  }), 200);
}

function resourceRead(request: ReturnType<typeof http>, actor: string, resourceId: string, status = 200) {
  return request(actor, `/resources/${resourceId}`, status);
}

function deny(result: Row, identifiers: readonly string[]) {
  assert.equal(result.message, "The requested record was not found.");
  for (const identifier of identifiers) assert(!JSON.stringify(result).includes(identifier));
}

function upcomingUsDst(after: string) {
  const current = new Date(after);
  function find(month: number, ordinal: number) {
    for (let year = current.getUTCFullYear();; year += 1) {
      const first = new Date(Date.UTC(year, month, 1));
      const date = new Date(Date.UTC(year, month, 1 + (7 - first.getUTCDay()) % 7 + 7 * (ordinal - 1)));
      if (date > current) return date.toISOString().slice(0, 10);
    }
  }
  return { spring: find(2, 2), autumn: find(10, 1) };
}

async function meetingRoomHttp(ctx: ReleaseScenarioContext, host: Host, actors: Actors, localDate: string) {
  const request = http(ctx.origin);
  const actor = actors[id.customer];
  const manager = actors[id.manager];
  const admin = actors[id.admin];
  const store = host.dataSource;
  const get = (bookingId: string) => request(actor, `/bookings/${bookingId}`, 200);
  const book = (time: string, status = 201, minutes = 30) => (
    request(actor, "/bookings", status, { body: meetingRoomBooking(localDate, time, minutes) })
  );
  const row = async (bookingId: string) => store.getRepository("ReserbaseBooking").findOneByOrFail({
    organizationId: id.organization, bookingId,
  });
  switch (ctx.id) {
    case "MR-01": {
      const openings = await availability(request, actor, localDate);
      assert.deepEqual(openings.slice(0, 3).map(({ startInstant, displayTimeZone }) => ({
        startInstant, displayTimeZone,
      })), ["09:10", "09:40", "10:10"].map((time) => ({
        startInstant: meetingRoomTime(localDate, time).startInstant, displayTimeZone: timeZone,
      })));
      assert(openings.every(({ startInstant, displayTimeZone }) => startInstant.endsWith("Z") && displayTimeZone === timeZone));
      const persistedState = await counts(host);
      assert.equal(persistedState.bookings, 0);
      return { publicState: openings.slice(0, 3), persistedState };
    }
    case "MR-02": {
      const reserved = await book("09:10", 201, 90);
      const confirmed = await get(reserved.bookingId);
      assert.equal(confirmed.status, "CONFIRMED");
      const allocation = await store.getRepository("ReserbaseBookingAllocation").findOneByOrFail({
        organizationId: id.organization, bookingId: reserved.bookingId,
      });
      assert.equal(allocation.targetId, id.room);
      assert.equal(Number(allocation.quantity), 1);
      const before = await counts(host);
      const invalid = await book("13:10", 422, 45);
      assert.equal(invalid.code, "SCHEDULE_NOT_AVAILABLE");
      const persistedState = await counts(host);
      assert.deepEqual(persistedState, before);
      return { publicState: { accepted: confirmed.status, rejected: invalid.code }, persistedState };
    }
    case "MR-03": {
      const baseline = await book("09:10", 201, 60);
      const overlap = await book("10:10", 409);
      assert.match(String(overlap.code), /CAPACITY_CONFLICT|RESOURCE_ASSIGNMENT_CONFLICT/u);
      const touch = await book("10:40");
      const allocations = await store.getRepository("ReserbaseBookingAllocation").find({
        where: { organizationId: id.organization, targetId: id.room },
        order: { allocationStartAt: "ASC" },
      });
      assert.equal(allocations.length, 2);
      assert.equal(allocations[0].bookingId, baseline.bookingId);
      assert.equal(allocations[1].bookingId, touch.bookingId);
      assert.equal(allocations[0].allocationEndAt.toISOString(), allocations[1].allocationStartAt.toISOString());
      return { publicState: { overlap: overlap.code, touching: touch.status }, persistedState: { allocations: allocations.length } };
    }
    case "MR-04":
    case "CX-01": {
      function roomUpdate(displayName: string, primaryScopeNodeId: string = id.location, owner?: string) {
        return {
          displayName,
          primaryScopeNodeId,
          additionalScopeNodeIds: [],
          capacity: { state: "VALUE", value: 1 },
          ownership: owner === undefined ? { kind: "ORGANIZATION" } : { kind: "PRINCIPAL", principalId: owner },
        };
      }
      const updated = await request(manager, `/resources/${id.room}`, 200, {
        method: "PATCH", body: roomUpdate("Managed Meeting Room"),
      });
      assert.equal(updated.displayName, "Managed Meeting Room");
      const hidden = await Promise.all([[id.sameTenantRoom, id.outside], [id.foreignRoom, id.foreignScope]].map(([resourceId, scope]) =>
        request(manager, `/resources/${resourceId}`, 404, { method: "PATCH", body: roomUpdate("Forbidden", scope) })));
      hidden.forEach((result) => deny(result, [id.sameTenantRoom, id.foreignRoom, "Outside Meeting Room", "Foreign Meeting Room"]));
      for (const [resourceId, primaryScopeNodeId] of [[id.sameTenantRoom, id.location], [id.room, id.outside]]) {
        deny(await request(manager, `/resources/${resourceId}`, 404, {
          method: "PATCH", body: roomUpdate("Unauthorized move", primaryScopeNodeId),
        }), [resourceId, primaryScopeNodeId]);
      }
      if (ctx.id === "CX-01") {
        const own = await request(actors[id.employee], `/resources/${id.employeeRoom}`, 200, {
          method: "PATCH", body: roomUpdate("Employee Managed Room", id.location, id.employee),
        });
        assert.equal(own.displayName, "Employee Managed Room");
        deny(await request(actors[id.employee], `/resources/${id.room}`, 404, {
          method: "PATCH", body: roomUpdate("Forbidden"),
        }), [id.room]);
        const customerBooking = await book("09:10");
        assert.equal((await get(customerBooking.bookingId)).status, "CONFIRMED");
        deny(await request(actors[id.secondCustomer], `/bookings/${customerBooking.bookingId}`, 404), [customerBooking.bookingId]);
        deny(await resourceRead(request, admin, id.foreignRoom, 404), [id.foreignRoom]);
        assert.equal((await resourceRead(request, admin, id.sameTenantRoom)).displayName, "Outside Meeting Room");
        deny(await resourceRead(request, actors[id.foreignAdmin], id.room, 404), [id.room]);
      }
      const persisted = await store.getRepository("ReserbaseResource").findOneByOrFail({
        organizationId: id.organization, resourceId: id.room,
      });
      assert.equal(persisted.displayName, updated.displayName);
      assert.equal(persisted.primaryScopeNodeId, id.location);
      const updates = await store.getRepository("ReserbaseAuditEntry").countBy({
        organizationId: id.organization, targetId: id.room, action: "resource.updated",
      });
      assert.equal(updates, 1);
      return { publicState: { resource: updated.displayName, refusals: hidden.map(({ code }) => code) }, persistedState: { displayName: persisted.displayName } };
    }
    case "MR-05": {
      const initial = await book("09:10");
      const before = await counts(host);
      const input = { key: "repeat-cancellation", body: { reason: "Room no longer needed" } };
      const first = await request(actor, `/bookings/${initial.bookingId}/cancel`, 200, input);
      const replay = await request(actor, `/bookings/${initial.bookingId}/cancel`, 200, input);
      assert.deepEqual(replay, first);
      assert.equal(first.status, "CANCELLED");
      const persisted = await row(initial.bookingId);
      assert.equal(persisted.status, "CANCELLED");
      const after = await counts(host);
      assert.equal(after.audits, before.audits + 1);
      const events = await store.getRepository("ReserbaseOutboxRecord").findBy({
        organizationId: id.organization, aggregateId: initial.bookingId,
      });
      assert.equal(events.filter(({ eventType }) => eventType === "booking.cancelled").length, 1);
      assert.equal(events.filter(({ eventType }) => eventType === "waitlist.promotion.requested").length, 1);
      assert.equal(after.outbox, before.outbox + 2);
      assert((await availability(request, actor, localDate)).some(({ startInstant }) => startInstant === initial.startInstant));
      return { publicState: { replayMatched: true, status: first.status }, persistedState: { cancellationAudit: after.audits - before.audits, status: persisted.status } };
    }
    case "CX-02": {
      const read = (kind: string, ownerId: string) => policyRead(request, admin, kind, ownerId);
      const put = (ownerKind: string, ownerId: string, value: object) => request(admin, "/policies/override", 200, {
        method: "PUT", body: { ownerKind, ownerId, policyKey, value },
      });
      function verify(result: Row, expected: string, ownerKind: string, ownerId: string, value?: number) {
        assert.equal(result.state, expected);
        assert.deepEqual(result.source, { ownerKind, ownerId });
        assert.equal(result.value, value);
        return result.state;
      }
      const states = [verify(await read("OFFERING", id.offering), "VALUE", "ORGANIZATION", id.organization, 60)];
      await put("SCOPE", id.location, { state: "VALUE", value: 90 });
      states.push(verify(await read("OFFERING", id.offering), "VALUE", "SCOPE", id.location, 90));
      await put("RESOURCE", id.room, { state: "UNLIMITED" });
      states.push(verify(await read("RESOURCE", id.room), "UNLIMITED", "RESOURCE", id.room));
      await put("OFFERING", id.offering, { state: "DISABLED" });
      states.push(verify(await read("OFFERING", id.offering), "DISABLED", "OFFERING", id.offering));
      const inherited = await put("OFFERING", id.offering, { state: "INHERIT" });
      assert.equal(inherited.value.state, "INHERIT");
      states.push(verify(await read("OFFERING", id.offering), "VALUE", "SCOPE", id.location, 90));
      const stored = await store.getRepository("ReserbasePolicyAssignment").findBy({ organizationId: id.organization });
      return { publicState: { states }, persistedState: { assignmentCount: stored.length } };
    }
    case "CX-03": {
      const dates = upcomingUsDst(localDate);
      const spring = await availability(request, actor, dates.spring, id.daylightOffering);
      const autumn = await availability(request, actor, dates.autumn, id.daylightOffering);
      assert(spring.length > 0 && spring.every(({ startInstant }) =>
        !localDateTimeForInstant({ instant: startInstant, timeZone }).localTime.startsWith("02:")));
      const repeated = autumn.filter(({ startInstant }) =>
        localDateTimeForInstant({ instant: startInstant, timeZone }).localTime === "01:10");
      assert.equal(repeated.length, 2);
      assert.equal(Date.parse(repeated[1].startInstant) - Date.parse(repeated[0].startInstant), 3_600_000);
      const booked = await request(actor, "/bookings", 201, {
        body: meetingRoomBooking(localDate, "00:00", 30, id.overnightOffering, id.overnightRoom),
      });
      const original = await get(booked.bookingId);
      const zonePath = `/policies/resolved?policyKey=timeZone&scopeNodeId=${id.location}`;
      const inherited = await request(admin, zonePath, 200);
      assert.equal(inherited.value, timeZone);
      assert.deepEqual(inherited.source, { ownerKind: "ORGANIZATION", ownerId: id.organization });
      const newZone = "America/Chicago";
      await request(admin, "/policies/override", 200, {
        method: "PUT", body: { ownerKind: "SCOPE", ownerId: id.location, policyKey: "timeZone",
          value: { state: "VALUE", value: newZone } },
      });
      const current = await request(admin, zonePath, 200);
      assert.equal(current.value, newZone);
      assert.deepEqual(current.source, { ownerKind: "SCOPE", ownerId: id.location });
      const changedSchedule = meetingRoomSchedule(
        [{ startTime: "00:00", endTime: "03:00" }], { timeZone: newZone },
      );
      for (const resourceId of [id.overnightRoom, id.overnightCompanionRoom]) {
        await request(admin, `/schedules/resources/${resourceId}`, 200, { method: "PUT", body: { schedule: changedSchedule } });
      }
      const after = await get(booked.bookingId);
      assert.deepEqual([after.startInstant, after.endInstant, after.timeZone], [original.startInstant, original.endInstant, original.timeZone]);
      const guards = await store.getRepository("ReserbaseInventoryGuard").findBy({
        organizationId: id.organization, targetId: id.overnightRoom,
      });
      assert.equal(new Set(guards.map(({ localDate }) => localDate)).size, 2);
      return {
        publicState: { missingLocalTimesSkipped: true, repeated: repeated.map(({ startInstant }) => startInstant),
          preserved: after.startInstant, currentScopeTimeZone: newZone },
        persistedState: { dates: guards.map(({ localDate }) => localDate).sort() },
      };
    }
    default: throw new Error(`Unknown meeting room scenario ${ctx.id}.`);
  }
}

function browserCommand(session: string, ...args: string[]) {
  try {
    return execFileSync("agent-browser", ["--session", session, ...args], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000,
    });
  } catch {
    const [command, argument, target] = args;
    const selector = command === "get" ? target : argument;
    const formControl = selector?.includes("admin-form-") || selector?.includes("policy-");
    const action = ["fill", "click", "get", "select", "wait"].includes(command) && formControl
      ? `${command} ${selector}`
      : command;
    throw new Error(`Agent Browser ${action} failed in the meeting-room administration flow.`);
  }
}

async function browserCase(ctx: ReleaseScenarioContext, host: Host, actors: Actors) {
  const session = `reserbase-meeting-room-${process.pid}-${randomUUID()}`;
  const browser = (...args: string[]) => browserCommand(session, ...args);
  const request = http(ctx.origin);
  const token = ctx.id === "CX-02" ? actors[id.admin] : actors[id.manager];
  const authenticate = (actor: string) => {
    browser("cookies", "set", "__Host-reserbase_session", actor, "--url", ctx.origin, "--secure", "--httpOnly");
    browser("cookies", "set", "__Host-reserbase.csrf", randomUUID(), "--url", ctx.origin, "--secure");
  };
  const page = (name: string) => {
    browser("open", ctx.origin + "/admin/reserbase/" + name);
    return browser("snapshot", "-i", "--delta");
  };
  return withBrowserCleanup(async () => {
    browser("set", "headers", '{"accept-language":"en"}');
    authenticate(token);
    if (ctx.id === "CX-02") {
      assert.match(page("scopes"), /Save policy override/u);
      browser("wait", "#policy-owner-id:enabled");
      browser("fill", "#policy-owner-id:enabled", id.location);
      browser("fill", "#policy-key:enabled", policyKey);
      const states = [];
      const submit = 'form[aria-labelledby="policy-form-title"] button[type=submit]:enabled';
      for (const state of ["VALUE", "DISABLED", "UNLIMITED", "INHERIT"]) {
        browser("wait", "#policy-state:enabled");
        browser("select", "#policy-state:enabled", state);
        if (state === "VALUE") browser("fill", "#policy-value:enabled", "45");
        browser("wait", submit);
        browser("click", submit);
        await waitFor(async () => {
          const result = await policyRead(request, token, "OFFERING", id.offering);
          return state === "INHERIT"
            ? result.state === "VALUE" && result.source.ownerKind === "ORGANIZATION"
            : result.state === state && result.source.ownerId === id.location && (state !== "VALUE" || result.value === 45);
        });
        states.push(state);
      }
      const assignment = await host.dataSource.getRepository("ReserbasePolicyAssignment").findOneByOrFail({
        organizationId: id.organization, ownerKind: "SCOPE", ownerId: id.location, policyKey,
      });
      assert.equal(assignment.state, "INHERIT");
      return {
        publicState: { states, resolved: await policyRead(request, token, "OFFERING", id.offering) },
        persistedState: { scopeOverride: assignment.state },
      };
    }

    assert.match(page("resources"), /Create resource/u);
    const fillResource = (resourceId: string, scope: string) => {
      fillMeetingRoomForm(browser, "admin-form-resource-create", [
        ["resourceId", "Resource identifier", resourceId],
        ["primaryScopeNodeId", "Primary scope identifier", scope],
        ["additionalScopeNodeIds", "Additional scopes as JSON", "[]"],
        ["displayName", "Display name", "Browser Meeting Room"],
        ["capacity", "Capacity as JSON", '{"state":"VALUE","value":1}'],
        ["ownership", "Ownership as JSON", '{"kind":"ORGANIZATION"}'],
        ["state", "Resource state", "ACTIVE"],
      ]);
    };
    fillResource("mr-browser-room", id.location);
    await waitFor(async () => (await host.dataSource.getRepository("ReserbaseResource").countBy({
      organizationId: id.organization, resourceId: "mr-browser-room",
    })) === 1);
    const publicResource = await resourceRead(request, token, "mr-browser-room");
    assert.equal(publicResource.displayName, "Browser Meeting Room");
    let previousError = "";
    for (const [resourceId, scope] of [["mr-browser-out-of-scope", id.outside], ["mr-browser-foreign", id.foreignScope]]) {
      fillResource(resourceId, scope);
      browser("wait", "--fn", `(() => {
        const error = document.querySelector("#admin-operation-error")?.innerText?.trim();
        return Boolean(error && error !== ${JSON.stringify(previousError)});
      })()`);
      previousError = browser("get", "text", "#admin-operation-error").trim();
      assert.match(previousError, /not found|AUTHORIZATION_DENIED/u);
      assert.equal(await host.dataSource.getRepository("ReserbaseResource").countBy({ resourceId }), 0);
    }
    if (ctx.id === "CX-01") {
      authenticate(actors[id.customer]);
      assert.doesNotMatch(page("resources"), /Create resource/u);
      authenticate(actors[id.employee]);
      assert.doesNotMatch(page("resources"), /Create resource/u);
      assert.match(page("schedules"), /Replace schedule/u);
      const fillSchedule = (resourceId: string) => {
        const schedule = meetingRoomSchedule([{ startTime: "09:40", endTime: "15:40" }]);
        fillMeetingRoomForm(browser, "admin-form-schedule-replace", [
          ["ownerKind", "Owner kind (resources or offerings)", "resources"],
          ["ownerId", "Owner identifier", resourceId],
          ["schedule", "Complete schedule as JSON", JSON.stringify(schedule)],
        ]);
      };
      fillSchedule(id.employeeRoom);
      await waitFor(async () => {
        const response = await fetch(ctx.origin + api + `/schedules/resources/${id.employeeRoom}`, {
          headers: { ...cookieHeaders(actors[id.employee]), connection: "close" },
          signal: AbortSignal.timeout(5_000),
        });
        return response.status === 200;
      });
      fillSchedule(id.room);
      browser("wait", "#admin-operation-error");
      assert.match(browser("get", "text", "#admin-operation-error"), /not found|AUTHORIZATION_DENIED/u);
      const mainSchedule = await request(actors[id.admin], `/schedules/resources/${id.room}`, 200);
      assert.equal(mainSchedule.rules[0].intervals[0].startTime, "09:10");
      authenticate(actors[id.admin]);
      assert.match(page("resources"), /Create resource/u);
      authenticate(actors[id.foreignAdmin]);
      page("resources");
      deny(await resourceRead(request, actors[id.foreignAdmin], "mr-browser-room", 404), ["mr-browser-room"]);
    }
    return { publicState: { created: publicResource.resourceId, outOfScopeHidden: true, crossTenantHidden: true }, persistedState: { created: 1, denied: 0 } };
  }, () => {
    browser("close");
  });
}

async function waitFor(condition: () => Promise<boolean>) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("The browser mutation did not reach committed public state.");
}

const headlessIds = ["MR-01", "MR-02", "MR-03", "MR-04", "MR-05", "CX-01", "CX-02", "CX-03", "CX-09"];
const browserIds = ["MR-04", "CX-01", "CX-02", "CX-09"];

async function run(ctx: ReleaseScenarioContext) {
  const host = createMeetingRoomHost(ctx.env);
  try {
    await host.migrateDataSource();
    await seedMeetingRoom(host.dataSource);
    if (ctx.id === "CX-09") {
      assert(ctx.surface === "headless" || ctx.surface === "browser" || ctx.surface === "protocol");
      const configured = ctx.env.RESERBASE_CREDENTIAL_PROTECTION_KEY;
      assert(configured);
      const credentialProtectionKey = Uint8Array.from(Buffer.from(configured, "base64url"));
      const password = await prepareMeetingRoomIdentity(host.dataSource, credentialProtectionKey);
      const state = await runMeetingRoomIdentity({
        dataSource: host.dataSource, credentialProtectionKey, password, origin: ctx.origin, surface: ctx.surface,
      });
      ctx.record({ publicState: state, persistedState: { identityRecordsVerified: true }, locale: "en", timeZone });
      return;
    }
    const actors: Actors = {};
    for (const principalId of [id.customer, id.secondCustomer, id.manager, id.employee, id.admin, id.foreignAdmin]) {
      actors[principalId] = await issueMeetingRoomSession(
        host, principalId, principalId === id.foreignAdmin ? id.foreignOrganization : id.organization,
      );
    }
    const date = await meetingRoomDate(host.dataSource);
    const observation = ctx.surface === "browser" ? await browserCase(ctx, host, actors)
      : await meetingRoomHttp(ctx, host, actors, date);
    ctx.record({ ...observation, locale: "en", timeZone });
  } finally {
    if (host.dataSource.isInitialized) await host.dataSource.destroy();
  }
}

export const releaseScenarios: readonly ReleaseScenarioCase[] = [
  ...meetingRoomContention,
  ...headlessIds.map((id) => ({ id, surface: "headless" as const, run })),
  ...browserIds.map((id) => ({ id, surface: "browser" as const, run })),
  { id: "CX-09", surface: "protocol", run },
];
