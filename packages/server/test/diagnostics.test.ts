import { createApplicationResult, createReserbase, StableError } from "@reserbase/core";
import { DataSource } from "typeorm";
import { expect, test } from "vitest";

import { createReserbaseBookingHost } from "../src/booking-host.js";
import {
  CORE_OPERATION_IDS,
  createMemoryRateLimitStore,
  createReserbaseServer,
  type AuthorizedCoreOperationServices,
  type RequestDiagnosticTrace,
} from "../src/index.js";

const probe = { async check() { return { components: [] }; } };
const core = createReserbase({
  authAdapter: {
    managementCapabilities: [],
    async resolve() {
      return {
        organizationId: "verified-org",
        principal: { kind: "principal", principalId: "private-principal" },
        permissions: [{ permissionId: "private-permission" }],
      };
    },
    async revokeSession() {},
  },
  requestEnvironment: {
    async resolve() {
      return { requestId: "verified-request", locale: "en", timeZone: "UTC" };
    },
  },
  healthProbe: probe,
  readinessProbe: probe,
});

const operations = Object.freeze(Object.fromEntries(CORE_OPERATION_IDS.map((id) => [
  id,
  async () => createApplicationResult({ category: "VALUE", payload: { result: "private-payload" } }),
]))) as unknown as AuthorizedCoreOperationServices;

test("request diagnostics correlate trusted context and omit raw request values", async () => {
  const logs: unknown[] = [];
  const metrics: unknown[] = [];
  const traces: RequestDiagnosticTrace[] = [];
  const server = createReserbaseServer({
    core,
    operations,
    dataSource: { isInitialized: true },
    rateLimit: { store: createMemoryRateLimitStore() },
    diagnostics: {
      logger(record: unknown) { logs.push(record); },
      metrics(record: unknown) { metrics.push(record); },
      tracing(record) { traces.push(record); },
    },
  });

  const response = await server.handle(new Request(
    "https://example.test/api/reserbase/v1/bookings/private-booking-id",
    {
      headers: {
        authorization: "Bearer secret-authorization",
        cookie: "session=secret-cookie",
        "x-organization-id": "forged-org",
        "x-request-id": "unverified-request",
        baggage: "tenant=private-baggage",
      },
    },
  ));
  expect(response.status).toBe(200);
  expect(logs).toContainEqual(expect.objectContaining({
    requestId: "verified-request",
    organizationId: "verified-org",
  }));
  expect(metrics).toContainEqual(expect.objectContaining({
    name: "request.duration",
    value: expect.any(Number),
  }));
  expect(traces).toEqual([
    { phase: "start", traceId: expect.any(String), method: "GET" },
    {
      phase: "finish",
      traceId: expect.any(String),
      status: 200,
      durationMs: expect.any(Number),
      requestId: "verified-request",
      organizationId: "verified-org",
      attributes: { method: "GET", operation: "booking.read", outcome: "success" },
    },
  ]);
  expect(traces[0]).toHaveProperty("traceId", traces[1]?.traceId);

  expect(JSON.stringify({ logs, metrics, traces })).not.toMatch(
    /private-|secret-|forged-org|unverified-request/,
  );
  expect(JSON.stringify(metrics)).not.toMatch(/verified-org|verified-request/);
});

test("throwing and rejected diagnostics sinks preserve the HTTP result", async () => {
  const server = createReserbaseServer({
    core,
    dataSource: { isInitialized: true },
    operations,
    rateLimit: { store: createMemoryRateLimitStore() },
    diagnostics: {
      logger() { throw new Error("cannot write log"); },
      async metrics() { throw new Error("cannot publish metric"); },
      tracing() { throw new Error("cannot start trace"); },
    },
  });

  const response = await server.handle(new Request(
    "https://example.test/api/reserbase/v1/bookings/booking",
  ));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ result: "private-payload" });
});

test("unmatched request diagnostics use bounded labels and omit unresolved identifiers", async () => {
  const records: unknown[] = [];
  const server = createReserbaseServer({
    core,
    dataSource: { isInitialized: true },
    diagnostics: {
      logger(record: unknown) { records.push(record); },
      metrics(record: unknown) { records.push(record); },
    },
  });
  const response = await server.handle(new Request(
    "https://example.test/private-path",
    {
      method: "SECRET-METHOD",
      headers: {
        "x-organization-id": "forged-org",
        "x-request-id": "unverified-request",
      },
    },
  ));
  expect(response.status).toBe(404);
  expect(records.length).toBeGreaterThan(0);
  expect(JSON.stringify(records)).not.toMatch(
    /private-path|SECRET-METHOD|forged-org|unverified-request/,
  );
});

test("booking capacity conflicts are counted from the stable operation error", async () => {
  const records: unknown[] = [];
  const server = createReserbaseServer({
    core,
    dataSource: { isInitialized: true },
    operations: {
      ...operations,
      async "booking.create"() {
        throw new StableError("INVENTORY_CAPACITY_CONFLICT", "private-inventory-error");
      },
    },
    rateLimit: { store: createMemoryRateLimitStore() },
    diagnostics: {
      metrics(record: unknown) { records.push(record); },
    },
  });
  const response = await server.handle(new Request(
    "https://example.test/api/reserbase/v1/bookings",
    {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "private-key" },
      body: JSON.stringify({
        serviceOfferingId: "private-offering",
        requestedTime: { kind: "FIXED_OCCURRENCE", occurrenceId: "private-occurrence" },
        partySize: 1,
        participantIds: [],
        resourceSelections: [],
      }),
    },
  ));
  expect(response.status).toBe(409);
  expect(records).toContainEqual(expect.objectContaining({
    name: "booking.conflict",
    value: 1,
  }));
  expect(JSON.stringify(records)).not.toMatch(/private-/);
});

test("booking-host preflights emit request metrics without resolving identity", async () => {
  const records: unknown[] = [];
  const host = createReserbaseBookingHost({
    dataSource: new DataSource({ type: "better-sqlite3", database: ":memory:" }),
    publicMountPaths: { apiPath: "/reservations" },
    async resolveRequestContext() { throw new Error("private-unexpected-context"); },
    diagnostics: {
      metrics(record: unknown) { records.push(record); },
    },
  });
  const response = await host.handle(new Request(
    "https://example.test/reservations/bookings",
    { method: "OPTIONS" },
  ));
  expect(response.status).toBe(204);
  expect(records).toContainEqual(expect.objectContaining({ name: "request.duration" }));
  expect(JSON.stringify(records)).not.toMatch(/reservations|private-/);
});

test("overlapping HTTP requests retain their own organizations through completion", async () => {
  const correlated: Array<{ requestId?: string; organizationId?: string }> = [];
  let signalEntered!: () => void;
  const entered = new Promise<void>((resolve) => { signalEntered = resolve; });
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const server = createReserbaseServer({
    core: {
      ...core,
      async resolveRequestContext(request) {
        const context = await core.resolveRequestContext(request);
        const first = request.headers.get("authorization") === "Bearer first";
        return {
          ...context,
          requestId: first ? "request-one" : "request-two",
          organizationId: first ? "organization-one" : "organization-two",
        };
      },
    },
    dataSource: { isInitialized: true },
    operations: {
      ...operations,
      async "booking.read"({ context }) {
        if (context.requestId === "request-one") {
          signalEntered();
          await firstGate;
        }
        return createApplicationResult({ category: "VALUE", payload: null });
      },
    },
    rateLimit: { store: createMemoryRateLimitStore() },
    diagnostics: {
      logger({ requestId, organizationId }) { correlated.push({ requestId, organizationId }); },
    },
  });
  const url = "https://example.test/api/reserbase/v1/bookings/booking";
  const first = server.handle(new Request(url, { headers: { authorization: "Bearer first" } }));
  await entered;
  try {
    expect((await server.handle(new Request(url))).status).toBe(200);
  } finally {
    releaseFirst();
  }
  expect((await first).status).toBe(200);
  expect(correlated).toEqual([
    { requestId: "request-two", organizationId: "organization-two" },
    { requestId: "request-one", organizationId: "organization-one" },
  ]);
});
