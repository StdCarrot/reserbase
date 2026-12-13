import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { requireOrganizationContext } from "@reserbase/core";
import { createReserbaseClient, ReserbaseApiError, type JsonObject } from "@reserbase/sdk";
import { PAYMENT_PROVIDER_JOB_ID } from "@reserbase/server";
import {
  commonContentionCases,
  runAgentBrowserSmoke,
  type CommonContentionId,
  type ContentionBookingCommand,
  type ReleaseScenarioCase,
  type ReleaseScenarioContext,
} from "@reserbase/testing";
import { createTypeOrmTenancyRepositories, readDatabaseTime } from "@reserbase/typeorm";
import type { DataSource } from "typeorm";

import { createCommonContentionFixture } from "../../shared/test/common-contention.js";
import { contentionControls } from "../../shared/test/contention-controls.js";
import { vehicleCatalog, vehicleSelection, vehicleWindow } from "../src/catalog.js";
import { autoServiceVehicleEntityName, type VehicleInput } from "../src/extension.js";
import { createAutoServiceProductionHost } from "../src/reserbase.js";
import { seedVehicleCatalog, vehicleActors, type VehicleActor } from "./vehicle-seed.js";

type Row = Record<string, unknown>;
type Context = ReleaseScenarioContext;
type RequestOptions = {
  readonly actor?: VehicleActor;
  readonly originIndex?: number;
  readonly organization?: string;
  readonly key?: string;
  readonly expected?: number | readonly number[];
  readonly body?: object;
};
type VehicleFixture = {
  readonly sessions: ReadonlyMap<VehicleActor, string>;
  readonly databaseTime: Date;
  connection?: DataSource;
  deliveryHost?: ReturnType<typeof createAutoServiceProductionHost>;
};

const { organizationId, otherOrganizationId, offeringId, bayIds, technicianIds } = vehicleCatalog;
const apiPath = "/api/reserbase/v1";
const extensionPath = "/extensions/auto-service";
const sessionCookie = "__Host-reserbase_session";
const csrfCookie = "__Host-reserbase.csrf";
const fixtures = new WeakMap<Context, VehicleFixture>();

export async function prepareReleaseHost(context: Context) {
  const host = createAutoServiceProductionHost(context.env);
  try {
    const dataSource = await host.migrateDataSource();
    await seedVehicleCatalog(dataSource, context.id);
    const sessions = new Map<VehicleActor, string>();
    for (const principalId of vehicleActors) {
      const session = await host.authAdapter.identity.issueSession({
        principalId,
        organizationId,
        source: "PASSWORD",
        permissionVersion: 0,
        expiresInSeconds: 900,
      });
      sessions.set(principalId, session.token);
    }
    fixtures.set(context, { sessions, databaseTime: await readDatabaseTime(dataSource.manager) });
  } finally {
    if (host.dataSource.isInitialized) await host.dataSource.destroy();
  }
}

export async function cleanupReleaseHost(context: Context) {
  const saved = fixtures.get(context);
  for (const dataSource of [saved?.connection, saved?.deliveryHost?.dataSource]) {
    if (dataSource?.isInitialized) await dataSource.destroy();
  }
}

function fixture(context: Context) {
  const value = fixtures.get(context);
  assert(value, "Vehicle service fixture was not prepared");
  return value;
}

function session(context: Context, actor: VehicleActor) {
  const token = fixture(context).sessions.get(actor);
  assert(token, "Vehicle service session was not issued");
  return token;
}

async function request(context: Context, path: string, options: RequestOptions = {}) {
  const { actor = "customer", originIndex = 0, organization = organizationId, key, body } = options;
  const origin = context.origins[originIndex % context.origins.length]!;
  const csrf = randomUUID();
  const method = body === undefined ? "GET" : "POST";
  const response = await fetch(`${origin}${apiPath}${path}`, {
    method,
    signal: AbortSignal.timeout(15_000),
    headers: {
      accept: "application/json",
      "accept-language": "en",
      "x-organization-id": organization,
      cookie: `${sessionCookie}=${session(context, actor)}; ${csrfCookie}=${csrf}`,
      ...(body === undefined ? {} : {
        "content-type": "application/json",
        "idempotency-key": key ?? randomUUID(),
        "x-csrf-token": csrf,
        origin,
      }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const payload = await response.json() as Row;
  const expected = options.expected ?? 200;
  const statuses = typeof expected === "number" ? [expected] : expected;
  assert(statuses.includes(response.status), `${method} ${path} returned ${response.status}: ${JSON.stringify(payload)}`);
  return { status: response.status, payload };
}

function appointment(
  context: Context,
  vehicle: VehicleInput,
  targetOffering: string = offeringId,
  resourceSelections: readonly ReturnType<typeof vehicleSelection>[] = [],
  index = 0,
) {
  return {
    serviceOfferingId: targetOffering,
    requestedTime: vehicleWindow(fixture(context).databaseTime, index),
    partySize: 1,
    participantIds: [],
    resourceSelections,
    extensionData: { "auto-service": { ...vehicle } },
  };
}

async function createAppointment(context: Context, body: JsonObject, options: RequestOptions = {}) {
  const { actor = "customer", originIndex = 0, organization = organizationId, key, expected = 201 } = options;
  const origin = context.origins[originIndex % context.origins.length]!;
  const csrf = randomUUID();
  let responseStatus: number | undefined;
  const client = createReserbaseClient({
    baseUrl: `${origin}${apiPath}`,
    async fetch(...args) {
      const response = await fetch(...args);
      responseStatus = response.status;
      return response;
    },
    headers: {
      "accept-language": "en",
      cookie: `${sessionCookie}=${session(context, actor)}; ${csrfCookie}=${csrf}`,
      "x-csrf-token": csrf,
      origin,
    },
  });
  let result: { status: number; payload: Row };
  try {
    const payload = await client.bookingCreate({
      organizationId: organization,
      idempotencyKey: key ?? randomUUID(),
      body,
      signal: AbortSignal.timeout(15_000),
    });
    assert(typeof payload === "object" && payload !== null && !Array.isArray(payload), "Expected a public booking");
    assert(responseStatus !== undefined, "Booking request did not reach the network");
    result = { status: responseStatus, payload: payload as Row };
  } catch (error) {
    if (!(error instanceof ReserbaseApiError)) throw error;
    result = { status: error.status, payload: { code: error.code, message: error.message } };
  }
  const statuses = typeof expected === "number" ? [expected] : expected;
  assert(statuses.includes(result.status), `Create booking returned ${result.status}: ${JSON.stringify(result.payload)}`);
  return result;
}

function combination(bay: string, technician: string) {
  return [
    vehicleSelection(offeringId, "bay", bay),
    vehicleSelection(offeringId, "technician", technician),
  ];
}

function readVehicle(context: Context, vehicleId: string, options: RequestOptions = {}) {
  return request(context, `${extensionPath}/vehicles/${encodeURIComponent(vehicleId)}`, {
    actor: "administrator", ...options,
  });
}

async function observe<T>(context: Context, read: (dataSource: DataSource) => Promise<T>) {
  const host = createAutoServiceProductionHost(context.env);
  try {
    return await read(await host.initializeDataSource());
  } finally {
    if (host.dataSource.isInitialized) await host.dataSource.destroy();
  }
}

function record(context: Context, publicState: unknown, persistedState: unknown) {
  context.record({ publicState, persistedState, locale: "en", timeZone: "UTC" });
}

async function committed(context: Context) {
  return observe(context, async (dataSource) => {
    const where = { organizationId };
    const [bookings, allocations, vehicles, guards, audits, idempotency, outbox] = await Promise.all([
      dataSource.getRepository("ReserbaseBooking").findBy(where),
      dataSource.getRepository("ReserbaseBookingAllocation").findBy(where),
      dataSource.getRepository(autoServiceVehicleEntityName).findBy(where),
      dataSource.getRepository("ReserbaseInventoryGuard").countBy(where),
      dataSource.getRepository("ReserbaseAuditEntry").countBy(where),
      dataSource.getRepository("ReserbaseIdempotencyRecord").countBy(where),
      dataSource.getRepository("ReserbaseOutboxRecord").countBy(where),
    ]);
    return {
      bookings: bookings.map(({ bookingId, serviceOfferingId, status, externalIdentifiers }) => ({
        bookingId, serviceOfferingId, status, externalIdentifiers,
      })),
      allocations: allocations.map(({ bookingId, resourceRequirementId, targetId }) => ({
        bookingId, resourceRequirementId, targetId,
      })),
      vehicles,
      guards,
      audits,
      idempotency,
      outbox,
      bookingColumns: dataSource.getMetadata("ReserbaseBooking").columns.map(({ databaseName }) => databaseName),
    };
  });
}

function assertCombination(state: Awaited<ReturnType<typeof committed>>, bookingId: unknown, expected?: string[]) {
  const selected = state.allocations.filter((row) => row.bookingId === bookingId);
  assert.equal(selected.length, 2);
  assert(selected.some(({ targetId }) => (bayIds as readonly unknown[]).includes(targetId)));
  assert(selected.some(({ targetId }) => (technicianIds as readonly unknown[]).includes(targetId)));
  if (expected !== undefined) assert.deepEqual(selected.map(({ targetId }) => targetId).sort(), expected.sort());
}

async function accepted(context: Context, generic: boolean) {
  const facts = generic ? {} : { category: "CAR", manufacturer: "ACME", model: "Roadster" };
  const vehicleId = generic ? "daily-inspection" : "roadster-vehicle";
  const result = await createAppointment(context, appointment(
    context,
    { vehicleId, ...facts },
    generic ? offeringId : "vehicle-manufacturer",
  ));
  const publicVehicle = await readVehicle(context, vehicleId);
  const persisted = await committed(context);
  const expected = {
    bookingId: result.payload.bookingId,
    vehicleId,
    category: "category" in facts ? facts.category : null,
    manufacturer: "manufacturer" in facts ? facts.manufacturer : null,
    model: "model" in facts ? facts.model : null,
  };
  assert.equal(result.payload.status, "CONFIRMED");
  assert.deepEqual(publicVehicle.payload, expected);
  assert.deepEqual(persisted.vehicles, [{ organizationId, ...expected }]);
  assert.equal(persisted.bookings.length, 1);
  assert.deepEqual(JSON.parse(String(persisted.bookings[0]!.externalIdentifiers)), {
    "auto-service.vehicleId": vehicleId,
  });
  assert(persisted.bookingColumns.every((column) => !column.includes("vehicle")));
  assertCombination(persisted, result.payload.bookingId);
  record(context, { booking: result.payload, vehicle: publicVehicle.payload }, persisted);
}

async function incompatible(context: Context) {
  const before = await committed(context);
  const invalid = [
    ["vehicle-category", { vehicleId: "missing-category" }],
    ["vehicle-category", { vehicleId: "wrong-category", category: "TRUCK" }],
    ["vehicle-manufacturer", { vehicleId: "missing-make", category: "CAR" }],
    ["vehicle-manufacturer", { vehicleId: "wrong-make", category: "CAR", manufacturer: "OTHER" }],
  ] as const;
  const results = [];
  for (const [offering, facts] of invalid) {
    const result = await createAppointment(context, appointment(context, facts, offering), { expected: 422 });
    assert.equal(result.payload.code, "VEHICLE_COMPATIBILITY_REJECTED");
    results.push({ offering, vehicleId: facts.vehicleId, code: result.payload.code });
  }
  const { extensionData: _extensionData, ...omitted } = appointment(
    context, { vehicleId: "omitted-facts" }, "vehicle-manufacturer",
  );
  const omittedResult = await request(context, "/bookings", { body: omitted, expected: 422 });
  assert.equal(omittedResult.payload.code, "VEHICLE_COMPATIBILITY_REJECTED");
  results.push({ offering: "vehicle-manufacturer", vehicleId: "omitted-facts", code: omittedResult.payload.code });
  const after = await committed(context);
  assert.deepEqual(after, before);
  record(context, results, after);
}

async function automatic(context: Context) {
  const first = await createAppointment(context, appointment(context, { vehicleId: "first" }));
  const firstState = await committed(context);
  assertCombination(firstState, first.payload.bookingId);
  const occupiedBay = String(firstState.allocations.find(({ targetId }) =>
    (bayIds as readonly unknown[]).includes(targetId))!.targetId);
  const unusedTechnician = technicianIds.find((technician) =>
    firstState.allocations.every(({ targetId }) => targetId !== technician))!;
  const rejected = await createAppointment(context, appointment(
    context, { vehicleId: "second" }, offeringId, combination(occupiedBay, unusedTechnician),
  ), { expected: 409 });
  assert.equal(rejected.payload.code, "INVENTORY_CAPACITY_CONFLICT");
  const after = await committed(context);
  assert.deepEqual(after, firstState);
  record(context, { confirmed: first.payload, rejected: rejected.payload.code }, after);
}

async function sharedBayContention(context: Context) {
  const choices = [combination("bay-a", "technician-a"), combination("bay-a", "technician-b").reverse()];
  assert.equal(new Set(context.origins).size, context.target === "sqlite" ? 1 : 2);
  const reserve = (index: number, key: string) => createAppointment(context,
    appointment(context, { vehicleId: `competing-${index}` }, offeringId, choices[index]),
    { originIndex: index, key, expected: index === 0 ? 201 : 409 });
  const results = await withPendingBooking(context, "vs05-holding", () => reserve(0, "vs05-holding"),
    () => reserve(1, "vs05-contender"));
  assert.equal(results[1].payload.code, "INVENTORY_CAPACITY_CONFLICT");
  const persisted = await committed(context);
  assert.equal(persisted.bookings.length, 1);
  assert.equal(persisted.vehicles.length, 1);
  assert.equal(persisted.vehicles[0]?.vehicleId, "competing-0");
  assertCombination(persisted, results[0].payload.bookingId, choices[0]!.map(({ targetId }) => targetId));

  const controls = contentionControls(context);
  await controls.arm({ originIndex: 0, idempotencyKey: "vs05-retry", phase: "BEFORE_COMMIT", behavior: "FAIL_TRANSIENT", failures: 1 });
  const retried = await createAppointment(context, appointment(context, { vehicleId: "retried-vehicle" }, offeringId, choices[0], 1), {
    key: "vs05-retry",
  });
  const attempts = await controls.attempts(0);
  assert.deepEqual(attempts, [{ attempt: 1, transient: true }, { attempt: 2, transient: false }]);
  const afterRetry = await committed(context);
  assert.equal(afterRetry.bookings.length, 2);
  assert.equal(afterRetry.vehicles.length, 2);
  assert.equal(afterRetry.outbox, persisted.outbox + 1);
  assert.equal(afterRetry.audits, persisted.audits + 1);
  assert.equal(afterRetry.idempotency, persisted.idempotency + 1);
  assertCombination(afterRetry, retried.payload.bookingId);
  record(context, { committed: results[0].payload, rejected: results[1].payload, retried: retried.payload, attempts }, afterRetry);
}

async function withPendingBooking<Winner, Contender>(
  context: Context,
  key: string,
  startWinner: () => Promise<Winner>,
  startContender: () => Promise<Contender>,
) {
  const controls = contentionControls(context);
  await controls.arm({ originIndex: 0, idempotencyKey: key, phase: "BEFORE_COMMIT", behavior: "PAUSE" });
  const winner = startWinner();
  void winner.catch(() => undefined);
  let contender: Promise<Contender> | undefined;
  try {
    await controls.waitForCheckpoint(0);
    contender = startContender();
    const settled = await Promise.race([contender.then(() => true), delay(50, false)]);
    assert.equal(settled, false, "The conflicting command passed an open inventory transaction");
  } finally {
    await controls.release(0);
  }
  assert(contender);
  return Promise.all([winner, contender]);
}

async function replacementFirst(context: Context, parallel: boolean) {
  const original = await createAppointment(context, appointment(
    context, { vehicleId: "original" }, offeringId, combination("bay-a", "technician-a"),
  ));
  const originalId = original.payload.bookingId;
  const competitor = () => createAppointment(context, appointment(
    context, { vehicleId: "competing" }, offeringId, combination("bay-b", "technician-b"),
  ), { key: "vs06-competing", expected: 201 });
  const reassign = () => request(context, `/bookings/${originalId}/reassign`, {
    actor: "manager",
    body: { resourceSelections: combination("bay-a", "technician-b") },
    originIndex: parallel ? 1 : 0,
    expected: 409,
  });
  const [competing, changed] = parallel
    ? await withPendingBooking(context, "vs06-competing", competitor, reassign)
    : [await competitor(), await reassign()];
  const persisted = await committed(context);
  assert.equal(persisted.bookings.find(({ bookingId }) => bookingId === originalId)?.status, "CONFIRMED");
  assert.equal(changed.payload.code, "INVENTORY_CAPACITY_CONFLICT");
  assertCombination(persisted, originalId, ["bay-a", "technician-a"]);
  assertCombination(persisted, competing.payload.bookingId, ["bay-b", "technician-b"]);
  record(context, { original: original.payload, competing, changed }, persisted);
}

async function isolation(context: Context) {
  const acceptedVehicle = await createAppointment(context, appointment(context, {
    vehicleId: "authorized-vehicle",
    category: "CAR",
    manufacturer: "ACME",
    model: "Roadster",
  }, offeringId, combination("bay-a", "technician-a")));
  const own = await readVehicle(context, "authorized-vehicle");
  assert.equal(own.payload.bookingId, acceptedVehicle.payload.bookingId);
  const unauthorized = await readVehicle(context, "authorized-vehicle", { actor: "customer", expected: 404 });
  assert.equal(unauthorized.payload.code, "AUTHORIZATION_DENIED");
  const foreignVehicle = await readVehicle(context, "other-vehicle", { expected: 404 });
  assert.equal(foreignVehicle.payload.code, "TENANT_RECORD_NOT_FOUND");
  const foreignScope = await readVehicle(context, "other-vehicle", { organization: otherOrganizationId, expected: 404 });
  assert.equal(foreignScope.payload.code, "TENANT_RECORD_NOT_FOUND");
  const clash = await createAppointment(context, appointment(
    context, { vehicleId: "clashing-vehicle" }, offeringId, combination("bay-a", "technician-b"),
  ), { expected: 409 });
  assert.equal(clash.payload.code, "INVENTORY_CAPACITY_CONFLICT");
  const persisted = await committed(context);
  assert.equal(persisted.vehicles.length, 1);
  assertCombination(persisted, own.payload.bookingId, ["bay-a", "technician-a"]);

  if (context.surface === "browser") {
    const path = `${context.origin}/admin/reserbase${extensionPath}/vehicles`;
    const token = session(context, "administrator");
    const customerToken = session(context, "customer");
    const administratorProof = randomUUID();
    const customerProof = randomUUID();
    const cookieOptions = ["--url", context.origin, "--secure", "--path", "/", "--sameSite", "Lax"];
    const cookies = (value: string, proof: string) => [
      ["cookies", "set", sessionCookie, value, ...cookieOptions, "--httpOnly"],
      ["cookies", "set", csrfCookie, proof, ...cookieOptions],
    ];
    const browserLocale = ["set", "headers", JSON.stringify({ "accept-language": "en" })];
    await runAgentBrowserSmoke({
      origin: context.origin,
      sessionPrefix: "reserbase-vehicle-authorized",
      sensitiveValues: [token, administratorProof],
      expectedSnapshotText: "authorized-vehicle · CAR · ACME · Roadster",
      interactionCommands: [
        browserLocale,
        ...cookies(token, administratorProof),
        ["open", path],
        ["snapshot", "-i", "--delta"],
        ["fill", "input[name=vehicleId]", "authorized-vehicle"],
        ["click", "button[type=submit]"],
        ["wait", "--text", "authorized-vehicle · CAR · ACME · Roadster"],
      ],
    });
    await runAgentBrowserSmoke({
      origin: context.origin,
      sessionPrefix: "reserbase-vehicle-unauthorized",
      sensitiveValues: [customerToken, customerProof],
      expectedSnapshotText: "Reserbase administration",
      interactionCommands: [
        browserLocale,
        ...cookies(customerToken, customerProof),
        ["open", path],
        ["snapshot", "-i", "--delta"],
        ["wait", "--fn", `Boolean(document.querySelector("[data-reserbase-admin]"))
          && !document.querySelector('a[href$="/extensions/auto-service/vehicles"]')
          && !document.querySelector('input[name="vehicleId"]')
          && (document.body.innerText.includes("This administration page is unavailable.")
            || document.body.innerText.includes("No administration sections are available."))`],
      ],
    });
  }
  record(context, { own: own.payload, codes: [unauthorized, foreignVehicle, foreignScope, clash].map(({ payload }) => payload.code) },
    persisted);
}

async function namespaces(context: Context) {
  const result = await createAppointment(context, appointment(context, { vehicleId: "namespace-proof" }));
  const publicVehicle = await readVehicle(context, "namespace-proof");
  assert.equal(publicVehicle.payload.bookingId, result.payload.bookingId);
  const summary = await request(context, `${extensionPath}/vehicle-summaries/namespace-proof`, { actor: "administrator" });
  assert.equal(summary.status, 200);
  assert.deepEqual(Object.keys(summary.payload).sort(), ["category", "manufacturer", "model", "vehicleId"]);
  assert.equal(summary.payload.vehicleId, publicVehicle.payload.vehicleId);
  const host = createAutoServiceProductionHost(context.env);
  try {
    const dataSource = await host.initializeDataSource();
    const connection = dataSource.createQueryRunner();
    try {
      const { namespace } = host;
      const core = dataSource.getMetadata("ReserbaseBooking");
      const extension = dataSource.getMetadata(autoServiceVehicleEntityName);
      const coreTable = await connection.getTable(core.tablePath);
      const hostTable = await connection.getTable(extension.tablePath);
      assert(coreTable, "Core booking migration did not create the namespaced table");
      assert(hostTable, "Extension migration did not create the namespaced vehicle table");
      if (namespace.strategy === "schema") {
        assert.equal(core.schema, namespace.schema);
        assert.equal(extension.schema, "public");
        assert.notEqual(core.schema, extension.schema);
      } else if (namespace.strategy === "database") {
        assert.equal(core.database, namespace.database);
        assert.equal(extension.database, new URL(context.env.RESERBASE_DATABASE_URL!).pathname.slice(1));
        assert.notEqual(core.database, extension.database);
      } else {
        assert(core.tableName.startsWith(namespace.tablePrefix));
        assert(extension.tableName.startsWith(`host_${namespace.tablePrefix}`));
      }
      const pending = await dataSource.showMigrations();
      assert.equal(pending, false);
      record(context, publicVehicle.payload, {
        core: core.tablePath, extension: extension.tablePath,
        strategy: namespace.strategy, pending, applicationProcesses: context.origins.length,
      });
    } finally {
      await connection.release();
    }
  } finally {
    if (host.dataSource.isInitialized) await host.dataSource.destroy();
  }
}

async function idempotency(context: Context) {
  const outcomes: Record<string, unknown> = {};
  const run = async (
    key: string,
    path: string,
    body: object,
    expected: number,
    different: { path?: string; body?: object },
    actor: VehicleActor = "customer",
  ) => {
    const initial = await request(context, path, { key, body, expected, actor });
    const observed = await committed(context);
    const repeat = await request(context, path, { key, body, expected, actor });
    assert.deepEqual(repeat.payload, initial.payload);
    const conflict = await request(context, different.path ?? path, {
      key, body: different.body ?? body, expected: 409, actor,
    });
    assert.equal(conflict.payload.code, "IDEMPOTENCY_CONFLICT");
    assert.deepEqual(await committed(context), observed);
    outcomes[key] = { result: initial.payload, conflict: conflict.payload.code };
    return initial.payload;
  };

  const approvalSelections = [
    vehicleSelection("vehicle-approved", "bay", "bay-a"),
    vehicleSelection("vehicle-approved", "technician", "technician-a"),
  ];
  const bookingBody = appointment(context, { vehicleId: "replayed-vehicle" }, "vehicle-approved", approvalSelections);
  const appointmentResult = await run("create", "/bookings", bookingBody, 201, {
    body: { ...bookingBody, extensionData: { "auto-service": { vehicleId: "changed-vehicle" } } },
  });
  const bookingPath = `/bookings/${appointmentResult.bookingId}`;
  const approved = await run("approve", `${bookingPath}/approve`, { requirementId: "approval", resourceSelections: approvalSelections }, 200, {
    body: { requirementId: "another-approval", resourceSelections: approvalSelections },
  }, "manager");
  assert.equal(approved.status, "CONFIRMED");
  await run("reschedule", `${bookingPath}/reschedule`, {
    requestedTime: vehicleWindow(fixture(context).databaseTime, 1), resourceSelections: [],
  }, 200, { body: { requestedTime: vehicleWindow(fixture(context).databaseTime, 2), resourceSelections: [] } });
  const cancelled = await run("cancel", `${bookingPath}/cancel`, { reason: "Requested by customer" }, 200, {
    body: { reason: "Vehicle unavailable" },
  });
  assert.equal(cancelled.status, "CANCELLED");

  const payable = await createAppointment(context, appointment(context, { vehicleId: "paid-vehicle" }, "vehicle-paid", [], 3));
  const payableOther = await createAppointment(context, appointment(context, { vehicleId: "other-paid-vehicle" }, "vehicle-paid", [], 4));
  const payment = await run("payment", `/bookings/${payable.payload.bookingId}/payment-intents`, {}, 202, {
    path: `/bookings/${payableOther.payload.bookingId}/payment-intents`,
  });
  const otherPayment = await request(context, `/bookings/${payableOther.payload.bookingId}/payment-intents`, {
    expected: 202, body: {},
  });
  await drainProvider(context, 2);
  const refund = await run("refund-partial", `/payment-intents/${payment.paymentIntentId}/refunds/partial`, {
    amountMinor: 1000,
  }, 202, { body: { amountMinor: 2000 } }, "administrator");
  await drainProvider(context, 1);
  const fullPath = `/payment-intents/${payment.paymentIntentId}/refunds/full`;
  const fullRefund = await run("refund-full", fullPath, {}, 202, {
    path: `/payment-intents/${otherPayment.payload.paymentIntentId}/refunds/full`,
  }, "administrator");
  await drainProvider(context, 1);
  const fullReplay = await request(context, fullPath, { actor: "administrator", key: "refund-full", body: {}, expected: 202 });
  assert.deepEqual(fullReplay.payload, fullRefund);
  const paymentState = await observe(context, async (dataSource) => {
    const payments = await dataSource.getRepository("ReserbasePaymentIntent").findBy({ organizationId });
    const refunds = await dataSource.getRepository("ReserbaseRefundIntent").findBy({ organizationId });
    assert.deepEqual(payments.map(({ state }) => state), ["CAPTURED", "CAPTURED"]);
    assert.equal(refunds.length, 2);
    assert(refunds.every(({ state }) => state === "SUCCEEDED"));
    assert.equal(refunds.find(({ refundIntentId }) => refundIntentId === refund.refundIntentId)?.amountMinor, 1000);
    assert.equal(refunds.find(({ refundIntentId }) => refundIntentId === fullRefund.refundIntentId)?.amountMinor, 9000);
    return { payments: payments.map(({ state }) => state), refunds: refunds.map(({ state, amountMinor }) => ({ state, amountMinor })) };
  });

  await observe(context, (dataSource) => createTypeOrmTenancyRepositories(dataSource).policyAssignments.put(
    requireOrganizationContext({
      organizationId, principal: { kind: "anonymous" }, permissions: [],
      requestId: "vehicle-idempotency-waitlist-policy", locale: "en", timeZone: "UTC",
    }),
    {
      owner: { organizationId, kind: "OFFERING", ownerId: offeringId },
      policyKey: "waitlist",
      value: { state: "VALUE", value: "MANUAL" },
    },
  ));
  const join = async (index: number) => request(context, "/waitlist", {
    expected: 201,
    body: {
      target: {
        ...vehicleWindow(fixture(context).databaseTime, index),
        serviceOfferingId: offeringId,
        scopeNodeId: vehicleCatalog.scopeNodeId,
        resourcePreferences: combination("bay-a", "technician-a").map(({ targetKind, targetId }) => ({ targetKind, targetId })),
      },
      quantity: 1,
    },
  });
  const [entry, another] = [await join(5), await join(6)];
  assert.equal(entry.payload.promotionPolicy, "MANUAL");
  assert.equal(another.payload.promotionPolicy, "MANUAL");
  const promoted = await run("promotion", `/waitlist/${entry.payload.waitlistEntryId}/promote`, {}, 202, {
    path: `/waitlist/${another.payload.waitlistEntryId}/promote`,
  }, "manager");
  assert.equal(promoted.bookingStatus, "HOLD", JSON.stringify(promoted));
  assert.equal(promoted.state, "OFFERED");
  assert(typeof promoted.offerExpiresAt === "string" && Date.parse(promoted.offerExpiresAt) > fixture(context).databaseTime.getTime());
  const persisted = await committed(context);
  assertCombination(persisted, promoted.bookingId);
  assert.equal(persisted.vehicles.length, 3);
  assert.equal(persisted.bookings.filter(({ bookingId }) => bookingId === promoted.bookingId).length, 1);
  record(context, outcomes, { ...persisted, paymentState });
}

async function drainProvider(context: Context, expected: number) {
  const saved = fixture(context);
  const host = saved.deliveryHost ??= createAutoServiceProductionHost(context.env);
  await host.initializeDataSource();
  const executor = host.server.jobExecution;
  assert(executor, "Payment provider outbox worker is unavailable");
  const result = await executor.runOnce({
    kind: "DELIVERY_OUTBOX",
    jobId: PAYMENT_PROVIDER_JOB_ID,
    batchSize: 10,
    attemptLimit: 8,
    deadlineMilliseconds: 5000,
    leaseDurationSeconds: 10,
    leaseOwner: "vehicle-payment-acceptance",
  });
  assert.equal(result.kind, "DELIVERY_OUTBOX");
  assert.equal(result.succeeded, expected);
}

function contentionHeaders(context: Context, actor: VehicleActor) {
  const csrf = randomUUID();
  return {
    "x-organization-id": organizationId,
    "accept-language": "en",
    cookie: `${sessionCookie}=${session(context, actor)}; ${csrfCookie}=${csrf}`,
    "x-csrf-token": csrf,
  };
}

async function commonFixture(context: Context, id: CommonContentionId) {
  const host = createAutoServiceProductionHost(context.env);
  const dataSource = await host.initializeDataSource();
  fixture(context).connection = dataSource;
  const requestedTime = vehicleWindow(fixture(context).databaseTime);
  const customer = contentionHeaders(context, "customer");
  const make = (
    times = requestedTime,
    serviceOfferingId: string = offeringId,
    resources = combination("bay-a", "technician-a"),
  ): ContentionBookingCommand => ({
    command: {
      path: `${apiPath}/bookings`,
      headers: customer,
      body: { serviceOfferingId, requestedTime: times, partySize: 1, participantIds: [], resourceSelections: resources },
    },
    expectedAllocations: resources.map(({ requirementId, targetId }) => ({
      requirementId, targetIds: [targetId], quantity: 1,
    })),
  });
  const primary = make();
  const shifted = (minutes: number) => {
    const offset = (instant: string) => new Date(Date.parse(instant) + minutes * 60_000).toISOString();
    return { ...requestedTime, startInstant: offset(requestedTime.startInstant), endInstant: offset(requestedTime.endInstant) };
  };
  const alternate = "vehicle-alternate";
  const date = requestedTime.startInstant.slice(0, 10);
  return createCommonContentionFixture(context, id, {
    dataSource,
    organizationId,
    primary,
    capacity: 1,
    locale: "en",
    timeZone: "UTC",
    boundary: { overlapping: make(shifted(45)).command, bufferOverlap: make(shifted(60)).command, touching: make(shifted(75)) },
    canonical: {
      contenders: [primary.command, make(requestedTime, offeringId, combination("bay-a", "technician-a").reverse()).command],
      expectedKeys: [`RESOURCE:bay-a:${date}`, `RESOURCE:technician-a:${date}`],
    },
    unrelated: {
      independentRead: {
        path: `${apiPath}/availability?${new URLSearchParams({ serviceOfferingId: alternate, durationMinutes: "60", startLocalDate: date, endLocalDate: date })}`,
        method: "GET",
        headers: customer,
      },
      independentWrite: make(requestedTime, alternate, [
        vehicleSelection(alternate, "bay", "bay-alternate"),
        vehicleSelection(alternate, "technician", "technician-alternate"),
      ]),
      sameResourceWrite: primary.command,
    },
    competingTransitions: {
      rescheduleSource: make(vehicleWindow(fixture(context).databaseTime, 1)),
      scopeNodeId: vehicleCatalog.scopeNodeId,
      promoteHeaders: contentionHeaders(context, "manager"),
    },
  });
}

export const releaseScenarios: readonly ReleaseScenarioCase[] = [
  { id: "VS-01", surface: "headless", run: (context) => accepted(context, false) },
  { id: "VS-02", surface: "headless", run: (context) => accepted(context, true) },
  { id: "VS-03", surface: "headless", run: incompatible },
  { id: "VS-04", surface: "headless", run: automatic },
  { id: "VS-05", surface: "contention", run: sharedBayContention },
  { id: "VS-06", surface: "headless", run: (context) => replacementFirst(context, false) },
  { id: "VS-06", surface: "contention", run: (context) => replacementFirst(context, true) },
  { id: "CX-05", surface: "headless", run: idempotency },
  { id: "CX-10", surface: "headless", run: isolation },
  { id: "CX-10", surface: "browser", run: isolation },
  { id: "CX-13", surface: "headless", run: namespaces },
  ...commonContentionCases("auto-service", commonFixture),
];
