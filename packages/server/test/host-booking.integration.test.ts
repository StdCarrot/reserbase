import {
  createOfferingAssignmentPolicy,
  createOrganizationOperationScope,
  createResourceRequirement,
  createSchedule,
  createScheduleOwnerReference,
  requireOrganizationContext,
  StableError,
  type AvailabilitySlot,
} from "@reserbase/core";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmPublicOccurrenceRepository,
  createTypeOrmPublicBookingQueryRepository,
  createTypeOrmResourceRequirementRepository,
  createTypeOrmScheduleRepository,
  createTypeOrmTenancyRepositories,
  readDatabaseTime,
} from "@reserbase/typeorm";
import { DataSource } from "typeorm";
import { expect, test } from "vitest";

import { createReserbaseClient } from "../../sdk/src/index.js";
import { createBookingService } from "../src/bookings/booking-service.js";
import { createReserbaseBookingHost } from "../src/booking-host.js";

const organizationId = "host-org";
const customerId = "host-customer";
const permissions = ["reserbase.catalog.read", "reserbase.booking.create"];
const restrictedCustomer = { kind: "principal", principalId: "restricted-customer" } as const;
const customer = { kind: "principal", principalId: customerId } as const;
const identity = {
  organizationId,
  principal: customer,
  permissions: permissions.map((permissionId) => ({ permissionId })),
};
const environment = { requestId: "host-test", locale: "en", timeZone: "UTC" };

async function seedBookingInventory(dataSource: DataSource, setupBufferMinutes = 0, cleanupBufferMinutes = 0) {
  const tenancy = createTypeOrmTenancyRepositories(dataSource);
  const context = requireOrganizationContext({ ...identity, ...environment });
  await dataSource.getRepository("ReserbasePrincipal").insert([customer, restrictedCustomer]);
  await tenancy.systemOrganizations.insert({
    organizationId,
    state: "ACTIVE",
    displayName: "Host",
  });
  await tenancy.systemOrganizations.insert({
    organizationId: "another-org",
    state: "ACTIVE",
    displayName: "Separate organization",
  });
  await tenancy.scopeHierarchy.createScope(context, {
    scopeNodeId: "location",
    parentScopeNodeId: null,
    kind: "LOCATION",
    displayName: "Site",
    state: "ACTIVE",
  });
  await tenancy.memberships.insert(context, {
    membershipId: "membership",
    principalId: customerId,
    assignedScopeNodeIds: [],
    permissionIds: permissions,
    roles: ["ORG_ADMIN"],
    state: "ACTIVE",
  });
  await tenancy.memberships.insert(context, {
    membershipId: "restricted-membership",
    principalId: restrictedCustomer.principalId,
    assignedScopeNodeIds: [],
    permissionIds: ["reserbase.catalog.read"],
    roles: ["CUSTOMER"],
    state: "ACTIVE",
  });
  await tenancy.services.insert(context, {
    serviceId: "service",
    displayName: "Room",
    state: "ACTIVE",
  });
  await tenancy.serviceOfferings.insert(context, {
    serviceOfferingId: "offering",
    scopeNodeId: "location",
    serviceId: "service",
    displayName: "Room",
    inventoryMode: "ON_DEMAND",
    ownership: { kind: "ORGANIZATION" },
    priceDefinition: null,
    visibility: "ORGANIZATION",
    state: "ACTIVE",
  });
  await tenancy.resources.insert(context, {
    resourceId: "room",
    primaryScopeNodeId: "location",
    additionalScopeNodeIds: [],
    displayName: "Room",
    capacity: { state: "VALUE", value: 1 },
    ownership: { kind: "ORGANIZATION" },
    state: "ACTIVE",
  });
  const schedule = createSchedule({
    timeZone: "UTC",
    rules: [{
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      intervals: [{ startTime: "09:00", endTime: "11:00" }],
    }],
    exceptions: [],
    startIncrementMinutes: 60,
    duration: { kind: "FIXED", minutes: 60 },
    setupBufferMinutes: 0,
    cleanupBufferMinutes: 0,
    leadTimeMinutes: 0,
    bookingHorizonMinutes: 43200,
  });
  const schedules = createTypeOrmScheduleRepository(dataSource);
  await schedules.replace(context, createScheduleOwnerReference({
    kind: "OFFERING", ownerId: "offering",
  }), createSchedule({ ...schedule, cleanupBufferMinutes }));
  await schedules.replace(context, createScheduleOwnerReference({
    kind: "RESOURCE", ownerId: "room",
  }), createSchedule({ ...schedule, setupBufferMinutes }));
  const owner = { organizationId, serviceOfferingId: "offering" };
  await createTypeOrmResourceRequirementRepository(dataSource).replace(
    context,
    createOfferingAssignmentPolicy({ ...owner, assignmentPolicy: "ASSIGN_AT_HOLD" }),
    [createResourceRequirement({
      ...owner,
      resourceRequirementId: "room-rule",
      targetKind: "RESOURCE",
      targetId: "room",
      resourceCount: 1,
      capacityUnitsPerResource: 1,
      customerSelectionAllowed: true,
      deferredPoolCapacity: null,
      eligibleResourceIds: [],
    })],
  );
}

test("the booking host exposes an authorized and persistent booking lifecycle", async () => {
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database: ":memory:",
    ...createReserbaseDataSourceConfiguration(createDatabaseNamespace({
      dialect: "sqlite",
      tablePrefix: "host_booking_",
    })),
  });
  await dataSource.initialize();
  try {
    await dataSource.runMigrations();
    await seedBookingInventory(dataSource, 15, 20);
    const start = await readDatabaseTime(dataSource.manager);
    start.setUTCDate(start.getUTCDate() + 7);
    const localDate = start.toISOString().slice(0, 10);
    const startInstant = `${localDate}T09:00:00.000Z`;
    const endInstant = `${localDate}T10:00:00.000Z`;
    const diagnosticMetrics: unknown[] = [];
    let prepared = 0;
    await dataSource.query("CREATE TABLE host_booking_facts (booking_id varchar(64) PRIMARY KEY)");

    const host = createReserbaseBookingHost({
      dataSource,
      publicMountPaths: { apiPath: "/booking-api" },
      async preparePublicCreation({ manager, offering, extensionData }) {
        prepared++;
        expect(manager.queryRunner?.isTransactionActive).toBe(true);
        expect(offering.serviceOfferingId).toBe("offering");
        if (extensionData?.fixture !== "host-reference") {
          throw new StableError("BOOKING_EXTENSION_UNSUPPORTED", "Host facts are required.");
        }
        return {
          externalIdentifiers: { reference: "host-reference" },
          async persist(bookingId) {
            await manager.query("INSERT INTO host_booking_facts VALUES (?)", [bookingId]);
          },
        };
      },
      diagnostics: {
        metrics(metric) { diagnosticMetrics.push(metric); },
      },
      async resolveRequestContext(request) {
        const session = request.headers.get("authorization");
        if (session === "Bearer wrong-organization") {
          return { ...environment, ...identity, organizationId: "another-org" };
        }
        if (session === "Bearer restricted-session") {
          return { ...environment, ...identity, principal: restrictedCustomer };
        }
        return session === "Bearer host-session"
          ? { ...environment, ...identity }
          : { ...environment, organizationId, principal: { kind: "anonymous" }, permissions: [] };
      },
    });
    expect(host.openApiDocument.servers).toEqual([{ url: "/booking-api" }]);
    const api = "https://host.example/booking-api";
    const availabilityPath = "/availability?" + new URLSearchParams({
      serviceOfferingId: "offering",
      startLocalDate: localDate,
      endLocalDate: localDate,
      durationMinutes: "60",
    });
    const authorization = "Bearer host-session";

    async function readAvailability() {
      const response = await host.handle(new Request(api + availabilityPath, {
        headers: { authorization },
      }));
      const value = await response.json() as AvailabilitySlot[];
      expect(response.status, JSON.stringify(value)).toBe(200);
      return value.map(({ startInstant, allocationStartInstant, allocationEndInstant }) => ({
        startInstant, allocationStartInstant, allocationEndInstant,
      }));
    }

    async function post(path: string, body: object, key: string, bearer = authorization) {
      const response = await host.handle(new Request(api + path, {
        method: "POST",
        headers: {
          authorization: bearer,
          "content-type": "application/json",
          "idempotency-key": key,
        },
        body: JSON.stringify(body),
      }));
      return { status: response.status, value: await response.json() };
    }

    const availableSlots = [
      { startInstant, allocationStartInstant: `${localDate}T08:45:00.000Z`, allocationEndInstant: `${localDate}T10:20:00.000Z` },
      { startInstant: endInstant, allocationStartInstant: `${localDate}T09:45:00.000Z`, allocationEndInstant: `${localDate}T11:20:00.000Z` },
    ];
    expect(await readAvailability()).toEqual(availableSlots);
    const booking = {
      serviceOfferingId: "offering",
      requestedTime: { kind: "ON_DEMAND", startInstant, endInstant, timeZone: "UTC" },
      partySize: 1,
      participantIds: [],
      resourceSelections: [{
        requirementId: "room-rule",
        targetKind: "RESOURCE",
        targetId: "room",
      }],
    };
    const unauthenticated = await host.handle(new Request(api + "/bookings", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "denied" },
      body: JSON.stringify(booking),
    }));
    expect(unauthenticated.status).toBe(401);
    const otherOrganization = await host.handle(new Request(api + availabilityPath, {
      headers: { authorization: "Bearer wrong-organization" },
    }));
    expect(otherOrganization.status, JSON.stringify(await otherOrganization.json())).toBe(404);

    const restricted = await post("/bookings", booking, "restricted", "Bearer restricted-session");
    expect(restricted.status).toBe(404);
    expect(restricted.value.code).toBe("AUTHORIZATION_DENIED");
    expect(diagnosticMetrics).toContainEqual(expect.objectContaining({
      name: "request.duration",
      attributes: { method: "POST", operation: "booking.create", outcome: "denial" },
    }));

    expect(prepared).toBe(0);
    const missingFacts = await post("/bookings", booking, "create");
    expect(missingFacts.value.code).toBe("BOOKING_EXTENSION_UNSUPPORTED");
    const withFacts = { ...booking, extensionData: { fixture: "host-reference" } };
    const created = await post("/bookings", {
      ...withFacts,
      requestedTime: {
        kind: "ON_DEMAND", startInstant: `${localDate}T18:00:00+09:00`,
        endInstant: `${localDate}T19:00:00.0+09:00`, timeZone: "UTC",
      },
    }, "create");
    expect(created.status, JSON.stringify(created.value)).toBe(201);
    expect(created.value).toMatchObject({ status: "CONFIRMED" });
    expect(await post("/bookings", withFacts, "create")).toEqual(created);
    expect(prepared).toBe(2);
    expect(await dataSource.query("SELECT booking_id FROM host_booking_facts")).toEqual([
      { booking_id: created.value.bookingId },
    ]);
    await expect(dataSource.getRepository("ReserbaseBookingAllocation").findOneByOrFail({
      organizationId, bookingId: created.value.bookingId,
    })).resolves.toMatchObject({
      allocationStartAt: new Date(availableSlots[0]!.allocationStartInstant),
      allocationEndAt: new Date(availableSlots[0]!.allocationEndInstant),
    });
    expect(await readAvailability()).toEqual([]);
    const rejected = await post("/bookings", {
      ...withFacts,
      requestedTime: { kind: "ON_DEMAND", startInstant: endInstant, endInstant: `${localDate}T11:00:00.000Z`, timeZone: "UTC" },
    }, "capacity-attempt");
    expect(rejected.status, JSON.stringify(rejected.value)).toBe(409);
    expect(diagnosticMetrics).toContainEqual(expect.objectContaining({
      name: "booking.conflict", value: 1, unit: "count",
    }));
    expect(diagnosticMetrics).toContainEqual(expect.objectContaining({
      name: "inventory.lock_wait", unit: "ms", attributes: { dialect: "sqlite" },
    }));
    expect(JSON.stringify(diagnosticMetrics)).not.toMatch(/host-org|host-test|capacity-attempt|room-rule/);


    const bookingId = created.value.bookingId;
    const canceled = await post(`/bookings/${bookingId}/cancel`, {
      reason: "Release the room",
    }, "cancel");
    expect(canceled.status, JSON.stringify(canceled.value)).toBe(200);
    expect(await readAvailability()).toEqual(availableSlots);
  } finally {
    await dataSource.destroy();
  }
});

test("the booking host validates SDK availability durations for both unscheduled inventory modes", async () => {
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database: ":memory:",
    ...createReserbaseDataSourceConfiguration(createDatabaseNamespace({
      dialect: "sqlite",
      tablePrefix: "host_availability_",
    })),
  });
  await dataSource.initialize();
  try {
    await dataSource.runMigrations();
    await seedBookingInventory(dataSource);
    const context = requireOrganizationContext({ ...identity, ...environment });
    const { serviceOfferings } = createTypeOrmTenancyRepositories(dataSource);
    const host = createReserbaseBookingHost({
      dataSource,
      publicMountPaths: { apiPath: "/booking-api" },
      async resolveRequestContext() { return { ...environment, ...identity }; },
    });
    const client = createReserbaseClient({
      baseUrl: "https://host.example/booking-api",
      fetch: (request) => host.handle(new Request(request)),
    });
    for (const inventoryMode of ["ON_DEMAND", "FIXED_OCCURRENCE"] as const) {
      const serviceOfferingId = `unscheduled-${inventoryMode.toLowerCase()}`;
      await serviceOfferings.insert(context, {
        serviceOfferingId,
        scopeNodeId: "location",
        serviceId: "service",
        displayName: "Unscheduled offering",
        inventoryMode,
        ownership: { kind: "ORGANIZATION" },
        priceDefinition: null,
        visibility: "ORGANIZATION",
        state: "ACTIVE",
      });
      const query = { serviceOfferingId, startLocalDate: "2030-08-01", endLocalDate: "2030-08-02" };
      await expect(client.invoke("availability.read", { query }))
        .rejects.toThrow("Query field durationMinutes is required.");
      await expect(client.invoke("availability.read", { query: { ...query, durationMinutes: 0 } }))
        .rejects.toMatchObject({ status: 400, code: "REQUEST_VALIDATION_FAILED" });
      await expect(client.invoke("availability.read", { query: { ...query, durationMinutes: 60 } }))
        .resolves.toEqual([]);
    }
  } finally {
    await dataSource.destroy();
  }
});

test("the booking host discovers and books co-timed fixed occurrences by ID", async () => {
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database: ":memory:",
    ...createReserbaseDataSourceConfiguration(createDatabaseNamespace({
      dialect: "sqlite",
      tablePrefix: "host_fixed_booking_",
    })),
  });
  await dataSource.initialize();
  try {
    await dataSource.runMigrations();
    await seedBookingInventory(dataSource);
    const context = requireOrganizationContext({ ...identity, ...environment });
    const offeringId = "fixed-offering";
    await createTypeOrmTenancyRepositories(dataSource).serviceOfferings.insert(context, {
      serviceOfferingId: offeringId,
      scopeNodeId: "location",
      serviceId: "service",
      displayName: "Guided tour",
      inventoryMode: "FIXED_OCCURRENCE",
      ownership: { kind: "ORGANIZATION" },
      priceDefinition: null,
      visibility: "ORGANIZATION",
      state: "ACTIVE",
    });
    await createTypeOrmScheduleRepository(dataSource).replace(
      context,
      createScheduleOwnerReference({ kind: "OFFERING", ownerId: offeringId }),
      createSchedule({
        timeZone: "Europe/Paris",
        rules: [],
        exceptions: [],
        startIncrementMinutes: 60,
        duration: { kind: "FIXED", minutes: 60 },
        setupBufferMinutes: 0,
        cleanupBufferMinutes: 0,
        leadTimeMinutes: 0,
        bookingHorizonMinutes: 43200,
      }),
    );
    const start = await readDatabaseTime(dataSource.manager);
    start.setUTCDate(start.getUTCDate() + 7);
    const localDate = start.toISOString().slice(0, 10);
    const startInstant = `${localDate}T09:00:00.000Z`;
    const endInstant = `${localDate}T10:00:00.000Z`;
    const occurrenceRepository = createTypeOrmPublicOccurrenceRepository(dataSource);
    const scope = createOrganizationOperationScope(context);
    for (const occurrenceId of ["tour-a", "tour-b"]) {
      await occurrenceRepository.insert(scope, {
        occurrenceId,
        serviceOfferingId: offeringId,
        scopeNodeId: "location",
        startInstant,
        endInstant,
        timeZone: "America/New_York",
        capacityState: "FINITE",
        capacity: 1,
      });
    }
    const host = createReserbaseBookingHost({
      dataSource,
      publicMountPaths: { apiPath: "/booking-api" },
      async resolveRequestContext() { return { ...environment, ...identity }; },
    });
    const api = "https://host.example/booking-api";
    const availabilityPath = "/availability?" + new URLSearchParams({
      serviceOfferingId: offeringId,
      startLocalDate: localDate,
      endLocalDate: localDate,
      durationMinutes: "60",
    });
    async function readAvailability() {
      const response = await host.handle(new Request(api + availabilityPath));
      const value = await response.json() as AvailabilitySlot[];
      expect(response.status, JSON.stringify(value)).toBe(200);
      return value;
    }

    const slots = await readAvailability();
    expect(slots).toMatchObject([
      { occurrenceId: "tour-a", startInstant, displayTimeZone: "Europe/Paris" },
      { occurrenceId: "tour-b", startInstant, displayTimeZone: "Europe/Paris" },
    ]);
    const response = await host.handle(new Request(api + "/bookings", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": "book-tour-a",
      },
      body: JSON.stringify({
        serviceOfferingId: offeringId,
        requestedTime: { kind: "FIXED_OCCURRENCE", occurrenceId: slots[0]!.occurrenceId },
        partySize: 1,
        participantIds: [],
        resourceSelections: [],
      }),
    }));
    const booking = await response.json();
    expect(response.status, JSON.stringify(booking)).toBe(201);
    expect(booking).toMatchObject({ status: "CONFIRMED" });
    expect(await readAvailability()).toMatchObject([{ occurrenceId: "tour-b" }]);

    const bookings = createBookingService({ dataSource });
    const other = await bookings.createPublic(context, {
      serviceOfferingId: offeringId,
      requestedTime: { kind: "FIXED_OCCURRENCE", occurrenceId: "tour-b" },
      partySize: 1, participantIds: [], resourceSelections: [],
      idempotencyKey: "fill-tour-b",
    });
    const transfer = {
      bookingId: booking.bookingId,
      requestedTime: { kind: "FIXED_OCCURRENCE", occurrenceId: "tour-b" },
      resourceSelections: [],
      idempotencyKey: "move-tour-a-to-b",
    } as const;
    await expect(bookings.reschedulePublic(context, transfer)).rejects.toMatchObject({
      code: "INVENTORY_CAPACITY_CONFLICT",
    });
    expect((await occurrenceRepository.findById(scope, "tour-a"))?.reservedQuantity).toBe(1);
    expect((await occurrenceRepository.findById(scope, "tour-b"))?.reservedQuantity).toBe(1);
    await bookings.cancelPublic(context, {
      bookingId: (other.payload as { bookingId: string }).bookingId,
      reason: null,
      idempotencyKey: "release-tour-b",
    });
    await bookings.reschedulePublic(context, { ...transfer, idempotencyKey: "retry-tour-transfer" });
    await expect(createTypeOrmPublicBookingQueryRepository(dataSource).findById(
      scope, booking.bookingId,
    )).resolves.toMatchObject({ bookingId: booking.bookingId, occurrenceId: "tour-b", startInstant });
    expect((await occurrenceRepository.findById(scope, "tour-a"))?.reservedQuantity).toBe(0);
    expect((await occurrenceRepository.findById(scope, "tour-b"))?.reservedQuantity).toBe(1);
    expect(await readAvailability()).toMatchObject([{ occurrenceId: "tour-a" }]);

    // The second move starts at the lexically later occurrence. Verify the
    // initial ordered occurrence lookups before either capacity update.
    const originalRunner = dataSource.createQueryRunner.bind(dataSource);
    const occurrenceOrder: unknown[] = [];
    dataSource.createQueryRunner = (mode) => {
      const runner = originalRunner(mode);
      const query = runner.query.bind(runner);
      runner.query = (async (...arguments_: Parameters<typeof query>) => {
        const [statement, parameters] = arguments_;
        if (/^SELECT .* FROM "host_fixed_booking_occurrence" "occurrence"/u.test(statement)) {
          occurrenceOrder.push(parameters?.at(-1));
        }
        return query(...arguments_);
      }) as typeof runner.query;
      return runner;
    };
    try {
      await bookings.reschedulePublic(context, {
        ...transfer,
        idempotencyKey: "move-tour-b-to-a",
        requestedTime: { kind: "FIXED_OCCURRENCE", occurrenceId: "tour-a" },
      });
    } finally {
      dataSource.createQueryRunner = originalRunner;
    }
    expect(occurrenceOrder.slice(0, 2)).toEqual(["tour-a", "tour-b"]);

    const moveOccurrence = async (days: number) => {
      const moved = new Date(startInstant);
      moved.setUTCDate(moved.getUTCDate() + days);
      return occurrenceRepository.update(scope, "tour-a", {
        serviceOfferingId: offeringId,
        scopeNodeId: "location",
        startInstant: moved.toISOString(),
        endInstant: new Date(moved.getTime() + 60 * 60_000).toISOString(),
        timeZone: "America/New_York",
        capacityState: "FINITE",
        capacity: 1,
      });
    };
    const sameOccurrence = {
      ...transfer,
      requestedTime: { kind: "FIXED_OCCURRENCE", occurrenceId: "tour-a" },
    } as const;
    await moveOccurrence(45);
    await expect(bookings.reschedulePublic(context, {
      ...sameOccurrence, idempotencyKey: "ineligible-same-occurrence",
    })).rejects.toMatchObject({ code: "OCCURRENCE_NOT_ELIGIBLE" });
    const queries = createTypeOrmPublicBookingQueryRepository(dataSource);
    await expect(queries.findById(scope, booking.bookingId)).resolves.toMatchObject({ occurrenceId: "tour-a", startInstant });
    expect((await occurrenceRepository.findById(scope, "tour-a"))?.reservedQuantity).toBe(1);

    const moved = await moveOccurrence(1);
    await bookings.reschedulePublic(context, {
      ...sameOccurrence, idempotencyKey: "eligible-same-occurrence",
    });
    await expect(queries.findById(scope, booking.bookingId)).resolves.toMatchObject({
      occurrenceId: "tour-a", startInstant: moved.startInstant,
    });
    expect((await occurrenceRepository.findById(scope, "tour-a"))?.reservedQuantity).toBe(1);
  } finally {
    await dataSource.destroy();
  }
});

test("the booking host requires proof before resolving a cookie-authenticated mutation", async () => {
  const dataSource = new DataSource({ type: "better-sqlite3", database: ":memory:" });
  const host = createReserbaseBookingHost({
    dataSource,
    async resolveRequestContext() {
      return { ...environment, principal: { kind: "anonymous" }, permissions: [] };
    },
  });
  const origin = "https://host.example";
  const headers = {
    cookie: "__Host-reserbase_session=browser-session; __Host-reserbase.csrf=proof",
    "content-type": "application/json",
    origin,
  };
  const post = (proofHeaders: Record<string, string>) => host.handle(new Request(
    origin + host.publicMountPaths.apiPath + "/bookings",
    {
      method: "POST",
      headers: { ...headers, ...proofHeaders },
      body: "{}",
    },
  ));
  const denied = await post({});
  expect(denied.status).toBe(403);
  expect(await denied.json()).toMatchObject({ code: "CSRF_VALIDATION_FAILED" });
  const validated = await post({ "x-csrf-token": "proof" });
  expect(validated.status).toBe(400);
});

test("the booking host advertises only its enabled REST methods", async () => {
  const dataSource = new DataSource({ type: "better-sqlite3", database: ":memory:" });
  const host = createReserbaseBookingHost({
    dataSource,
    async resolveRequestContext() {
      throw new Error("Disabled routes and OPTIONS must not resolve identity");
    },
  });
  expect(host.openApiDocument.paths).toMatchObject({
    "/availability": { get: { operationId: "availability.read" } },
    "/bookings": { post: { operationId: "booking.create" } },
    "/bookings/{bookingId}/cancel": { post: { operationId: "booking.cancel" } },
  });
  expect(host.openApiDocument).toHaveProperty(["paths", "/availability", "get", "parameters"], [
    expect.objectContaining({ name: "serviceOfferingId", required: true }),
    expect.objectContaining({ name: "startLocalDate", required: true }),
    expect.objectContaining({ name: "endLocalDate", required: true }),
    expect.objectContaining({ name: "durationMinutes", required: true }),
    expect.objectContaining({ name: "displayTimeZone", required: false }),
  ]);
  expect(host.openApiDocument).toHaveProperty([
    "paths", "/availability", "get", "responses", "200", "content", "application/json",
    "schema", "items", "properties", "occurrenceId",
  ], {
    type: "string",
    description: "Present for a published fixed occurrence.",
  });
  expect(Object.keys(host.openApiDocument.paths as object)).toHaveLength(3);
  expect(host.openApiDocument.paths).not.toHaveProperty(["/bookings", "get"]);
  expect(host.openApiDocument.paths).not.toHaveProperty(["/bookings/{bookingId}/confirm-hold"]);
  expect(host.openApiDocument).toHaveProperty(
    ["components", "securitySchemes", "bearerAuth"],
    { type: "http", scheme: "bearer" },
  );
  expect(host.openApiDocument["x-reserbase-permissions"]).toEqual([
    "reserbase.booking.create", "reserbase.booking.manage", "reserbase.catalog.read",
  ]);
  const api = "https://host.example/api/reserbase/v1";
  const options = await host.handle(new Request(api + "/bookings", { method: "OPTIONS" }));
  expect(options.headers.get("allow")).toBe("POST, OPTIONS");
  expect((await host.handle(new Request(api + "/bookings"))).status).toBe(405);
  expect((await host.handle(new Request(api + "/bookings/booking-id"))).status).toBe(404);
  expect((await host.handle(new Request(api + "/bookings/booking-id/confirm-hold", { method: "POST" }))).status).toBe(404);
  const outside = await host.handle(new Request("https://host.example/other", {
    method: "HEAD",
    headers: { "x-request-id": "host-head" },
  }));
  expect(outside.status).toBe(404);
  expect(outside.headers.get("cache-control")).toBe("no-store");
  expect(outside.headers.get("x-request-id")).toBe("host-head");
  expect(await outside.text()).toBe("");
});

test("the booking host can opt into the ordinary hold confirmation route", async () => {
  const dataSource = new DataSource({
    type: "better-sqlite3", database: ":memory:",
    ...createReserbaseDataSourceConfiguration(createDatabaseNamespace({ dialect: "sqlite", tablePrefix: "host_confirmation_" })),
  });
  await dataSource.initialize();
  try {
    await dataSource.runMigrations();
    await seedBookingInventory(dataSource);
    await createTypeOrmTenancyRepositories(dataSource).policyAssignments.put(
      requireOrganizationContext({ ...environment, ...identity }), {
        owner: { organizationId, kind: "OFFERING", ownerId: "offering" },
        policyKey: "holdMinutes", value: { state: "VALUE", value: 10 },
      },
    );
    const host = createReserbaseBookingHost({
      dataSource, enableHoldConfirmation: true,
      async resolveRequestContext() { return { ...environment, ...identity }; },
    });
    expect(host.openApiDocument.paths).toHaveProperty([
      "/bookings/{bookingId}/confirm-hold", "post", "operationId",
    ], "booking.confirmHold");
    const start = await readDatabaseTime(dataSource.manager);
    start.setUTCDate(start.getUTCDate() + 7);
    const date = start.toISOString().slice(0, 10);
    const api = "https://host.example" + host.publicMountPaths.apiPath;
    const created = await host.handle(new Request(api + "/bookings", {
      method: "POST", headers: { "content-type": "application/json", "idempotency-key": "create-host-hold" },
      body: JSON.stringify({
        serviceOfferingId: "offering", requestedTime: {
          kind: "ON_DEMAND", startInstant: `${date}T09:00:00.000Z`, endInstant: `${date}T10:00:00.000Z`, timeZone: "UTC",
        },
        partySize: 1, participantIds: [], resourceSelections: [],
      }),
    }));
    expect(created.status).toBe(201);
    const held = await created.json() as { bookingId: string };
    expect(held).toMatchObject({ status: "HOLD" });
    const path = `${api}/bookings/${held.bookingId}/confirm-hold`;
    const confirm = (key?: string) => host.handle(new Request(path, {
      method: "POST", headers: key === undefined ? {} : { "idempotency-key": key },
    }));
    expect((await confirm()).status).toBe(400);
    const confirmed = await confirm("confirm-host-hold");
    expect(confirmed.status).toBe(200);
    const result = await confirmed.json();
    expect(result).toMatchObject({ bookingId: held.bookingId, status: "CONFIRMED" });
    await expect((await confirm("confirm-host-hold")).json()).resolves.toEqual(result);
  } finally {
    await dataSource.destroy();
  }
});
