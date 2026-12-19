import {
  StableError,
  createOfferingAssignmentPolicy,
  createOrganizationOperationScope,
  createReserbase,
  createResourceRequirement,
  createSchedule,
  createScheduleOwnerReference,
  requireOrganizationContext,
  type ProbeResult,
  type ReserbaseConfig,
  type ReserbaseRequestContext,
} from "@reserbase/core";
import {
  createDatabaseFixture,
  type DatabaseFixture,
  type DatabaseFixtureDialect,
} from "@reserbase/testing";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmCalendarRepository,
  createTypeOrmMaintenanceJobRepository,
  createTypeOrmResourceRequirementRepository,
  createTypeOrmScheduleRepository,
  createTypeOrmTenancyRepositories,
  type DatabaseNamespace,
} from "@reserbase/typeorm";
import type { DataSource } from "typeorm";
import { describe, expect, test } from "vitest";

import {
  createAuthorizedCalDavBookingOperations,
  createBookingService,
  createMemoryRateLimitStore,
  createReserbaseServer,
  type PublicAuthorizationService,
} from "../src/index.js";

type MatrixTarget = Readonly<{
  fixtureDialect: DatabaseFixtureDialect;
  name: "mysql-database" | "mysql-prefix" | "postgres-schema" | "sqlite-prefix";
  namespace(fixture: DatabaseFixture): DatabaseNamespace;
}>;

type StoredState = Readonly<{
  bookings: readonly Readonly<{
    bookingId: string;
    cancelled: boolean;
    endInstant: string;
    offeringId: string;
    startInstant: string;
    status: string;
  }>[];
  calendarObjects: readonly Readonly<{
    bookingId: string;
    etag: string;
    href: string;
    sequence: number;
    uid: string;
  }>[];
  syncChanges: readonly Readonly<{
    deleted: boolean;
    etag: string | null;
    href: string;
    sequence: number;
  }>[];
}>;

const origin = "https://matrix.example.test";
const basePath = "/reserbase/dav";
const organizationId = "matrix-organization";
const principalId = "matrix-principal";
const scopeNodeId = "matrix-location";
const mainOfferingId = "matrix-offering";
const policyOfferingId = "matrix-policy-offering";
const resourceId = "matrix-resource";
const requirementId = "matrix-requirement";
const collectionPath =
  `${basePath}/calendars/${principalId}/bookings/`;
const mainObjectPath = `${collectionPath}matrix-main.ics`;
const policyObjectPath = `${collectionPath}matrix-policy.ics`;
const inventoryObjectPath = `${collectionPath}matrix-inventory.ics`;
const authorizationObjectPath = `${collectionPath}matrix-authorization.ics`;

const matrixTargets: readonly MatrixTarget[] = Object.freeze([
  Object.freeze({
    fixtureDialect: "postgres",
    name: "postgres-schema",
    namespace: () => createDatabaseNamespace({
      dialect: "postgres",
      schema: "calendar_matrix",
    }),
  }),
  Object.freeze({
    fixtureDialect: "mysql",
    name: "mysql-database",
    namespace: (fixture: DatabaseFixture) => createDatabaseNamespace({
      dialect: "mysql",
      database: fixture.namespaceDatabaseName,
    }),
  }),
  Object.freeze({
    fixtureDialect: "mysql",
    name: "mysql-prefix",
    namespace: () => createDatabaseNamespace({
      dialect: "mysql",
      tablePrefix: "calendar_matrix_",
    }),
  }),
  Object.freeze({
    fixtureDialect: "sqlite",
    name: "sqlite-prefix",
    namespace: () => createDatabaseNamespace({
      dialect: "sqlite",
      tablePrefix: "calendar_matrix_",
    }),
  }),
]);

function requestContext(requestId: string): ReserbaseRequestContext {
  return Object.freeze({
    locale: "en",
    organizationId,
    permissions: Object.freeze([
      Object.freeze({ permissionId: "reserbase.booking.create" }),
      Object.freeze({ permissionId: "reserbase.booking.manage" }),
    ]),
    principal: Object.freeze({
      kind: "principal" as const,
      principalId,
    }),
    requestId,
    timeZone: "UTC",
  });
}

function core() {
  const available: ProbeResult = Object.freeze({
    components: Object.freeze([Object.freeze({
      name: "database",
      status: "available" as const,
    })]),
  });
  const config: ReserbaseConfig = {
    authAdapter: {
      managementCapabilities: [],
      async resolve(request) {
        return {
          organizationId,
          permissions: requestContext("core-request").permissions,
          principal: requestContext("core-request").principal,
        };
      },
      async revokeSession() {},
    },
    healthProbe: { async check() { return available; } },
    readinessProbe: { async check() { return available; } },
    requestEnvironment: {
      async resolve() {
        return {
          locale: "en",
          requestId: "core-request",
          timeZone: "UTC",
        };
      },
    },
  };
  return createReserbase(config);
}

function schedule() {
  return createSchedule({
    bookingHorizonMinutes: 525_600,
    cleanupBufferMinutes: 0,
    duration: { kind: "FIXED", minutes: 60 },
    exceptions: [],
    leadTimeMinutes: 0,
    rules: [{
      intervals: [{ startTime: "00:00", endTime: "23:59" }],
      weekdays: [1, 2, 3, 4, 5, 6, 7],
    }],
    setupBufferMinutes: 0,
    startIncrementMinutes: 1,
    timeZone: "UTC",
  });
}

function calendarObject(input: Readonly<{
  end: string;
  offeringId: string;
  sequence: number;
  start: string;
  summary: string;
  uid: string;
}>) {
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Reserbase Matrix//EN",
    "BEGIN:VEVENT",
    `UID:${input.uid}`,
    "DTSTAMP:20260727T000000Z",
    `SEQUENCE:${input.sequence}`,
    `DTSTART:${input.start}`,
    `DTEND:${input.end}`,
    `SUMMARY:${input.summary}`,
    `X-RESERBASE-SERVICE-OFFERING-ID:${input.offeringId}`,
    "X-RESERBASE-PARTY-SIZE:1",
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");
}

function davRequest(
  path: string,
  init: RequestInit & { headers?: Record<string, string> } = {},
) {
  return new Request(`${origin}${path}`, {
    ...init,
    headers: {
      authorization: "Basic matrix-application-password",
      ...(init.headers ?? {}),
    },
  });
}

async function seed(dataSource: DataSource) {
  const context = requireOrganizationContext(requestContext("matrix-seed"));
  const tenancy = createTypeOrmTenancyRepositories(dataSource);
  await tenancy.systemOrganizations.insert({
    displayName: "Calendar Matrix",
    organizationId,
    state: "ACTIVE",
  });
  await dataSource.getRepository("ReserbasePrincipal").insert({
    kind: "principal",
    principalId,
  });
  await tenancy.scopeHierarchy.createScope(context, {
    displayName: "Matrix Location",
    kind: "LOCATION",
    parentScopeNodeId: null,
    scopeNodeId,
    state: "ACTIVE",
  });
  await tenancy.memberships.insert(context, {
    assignedScopeNodeIds: [],
    membershipId: "matrix-membership",
    permissionIds: ["reserbase.booking.create"],
    principalId,
    roles: ["CUSTOMER"],
    state: "ACTIVE",
  });
  await tenancy.services.insert(context, {
    displayName: "Matrix Service",
    serviceId: "matrix-service",
    state: "ACTIVE",
  });
  for (const [serviceOfferingId, displayName] of [
    [mainOfferingId, "Matrix Offering"],
    [policyOfferingId, "Matrix Policy Offering"],
  ] as const) {
    await tenancy.serviceOfferings.insert(context, {
      displayName,
      inventoryMode: "ON_DEMAND",
      ownership: { kind: "ORGANIZATION" },
      priceDefinition: null,
      scopeNodeId,
      serviceId: "matrix-service",
      serviceOfferingId,
      state: "ACTIVE",
      visibility: "ORGANIZATION",
    });
  }
  await tenancy.resources.insert(context, {
    additionalScopeNodeIds: [],
    capacity: { state: "VALUE", value: 1 },
    displayName: "Matrix Resource",
    ownership: { kind: "ORGANIZATION" },
    primaryScopeNodeId: scopeNodeId,
    resourceId,
    state: "ACTIVE",
  });
  await tenancy.policyAssignments.put(context, {
    owner: {
      kind: "OFFERING",
      organizationId,
      ownerId: policyOfferingId,
    },
    policyKey: "reschedulingCutoffMinutes",
    value: { state: "VALUE", value: 1_000_000 },
  });
  const schedules = createTypeOrmScheduleRepository(dataSource);
  for (const owner of [
    createScheduleOwnerReference({ kind: "OFFERING", ownerId: mainOfferingId }),
    createScheduleOwnerReference({ kind: "OFFERING", ownerId: policyOfferingId }),
    createScheduleOwnerReference({ kind: "RESOURCE", ownerId: resourceId }),
  ]) {
    await schedules.replace(context, owner, schedule());
  }
  await createTypeOrmResourceRequirementRepository(dataSource).replace(
    context,
    createOfferingAssignmentPolicy({
      assignmentPolicy: "ASSIGN_AT_HOLD",
      organizationId,
      serviceOfferingId: mainOfferingId,
    }),
    [createResourceRequirement({
      capacityUnitsPerResource: 1,
      customerSelectionAllowed: true,
      deferredPoolCapacity: null,
      eligibleResourceIds: [],
      organizationId,
      resourceCount: 1,
      resourceRequirementId: requirementId,
      serviceOfferingId: mainOfferingId,
      targetId: resourceId,
      targetKind: "RESOURCE",
    })],
  );
}

async function storedState(dataSource: DataSource): Promise<StoredState> {
  const bookings = await dataSource.getRepository("ReserbaseBooking").find({
    order: { bookingId: "ASC" },
  });
  const calendarObjects = await dataSource
    .getRepository("ReserbaseCalendarObject").find({
      order: { href: "ASC" },
    });
  const syncChanges = await dataSource
    .getRepository("ReserbaseCalendarSyncChange").find({
      order: { sequence: "ASC" },
    });
  return Object.freeze({
    bookings: Object.freeze(bookings.map((booking) => Object.freeze({
      bookingId: String(booking.bookingId),
      cancelled: booking.cancelledAt !== null,
      endInstant: (booking.endAt as Date).toISOString(),
      offeringId: String(booking.serviceOfferingId),
      startInstant: (booking.startAt as Date).toISOString(),
      status: String(booking.status),
    }))),
    calendarObjects: Object.freeze(calendarObjects.map((object) => Object.freeze({
      bookingId: String(object.bookingId),
      etag: String(object.etag),
      href: String(object.href),
      sequence: Number(object.sequence),
      uid: String(object.uid),
    }))),
    syncChanges: Object.freeze(syncChanges.map((change) => Object.freeze({
      deleted: Boolean(change.deleted),
      etag: change.etag === null ? null : String(change.etag),
      href: String(change.href),
      sequence: Number(change.sequence),
    }))),
  });
}

function syncToken(body: string) {
  const value = /<D:sync-token>([^<]+)<\/D:sync-token>/u.exec(body)?.[1];
  expect(value).toMatch(/^urn:reserbase:sync:\d+$/u);
  return value as string;
}

describe("CalDAV database behavior matrix", () => {
  test.each(matrixTargets)("preserves booking truth on $name", async (target) => {
    const fixture = await createDatabaseFixture(target.fixtureDialect);
    let dataSource: DataSource | undefined;
    try {
      const configuration = createReserbaseDataSourceConfiguration(
        target.namespace(fixture),
      );
      dataSource = fixture.createDataSource({
        entities: configuration.entities,
        migrations: configuration.migrations,
        synchronize: false,
      });
      await dataSource.initialize();
      await dataSource.runMigrations();
      await seed(dataSource);

      const authorizedOperationIds: string[] = [];
      const authorization: PublicAuthorizationService = {
        async authorize(context, definition) {
          authorizedOperationIds.push(definition.operationId);
          if (context.requestId === "authorization-denied") {
            throw new StableError(
              "AUTHORIZATION_DENIED",
              "The matrix operation is not authorized.",
            );
          }
          return createOrganizationOperationScope(
            requireOrganizationContext(context),
          );
        },
      };
      const bookingService = createBookingService({ dataSource });
      const bookingOperations = createAuthorizedCalDavBookingOperations({
        authorization,
        services: {
          cancel: bookingService.cancelPublic,
          create: bookingService.createPublic,
          reschedule: bookingService.reschedulePublic,
        },
      });
      const server = createReserbaseServer({
        caldav: {
          async authenticate(request) {
            if (
              request.headers.get("authorization")
                !== "Basic matrix-application-password"
            ) {
              return undefined;
            }
            return Object.freeze({
              credentialId: "matrix-application-password",
              organizationId,
              principalId,
              scopes: Object.freeze([
                "calendar:read" as const,
                "calendar:write" as const,
              ]),
            });
          },
          bookingOperations,
          requireAtomicProjection: true,
          requestContext(_auth, request) {
            return requestContext(
              request.headers.get("x-matrix-request-id") ?? "matrix-request",
            );
          },
          store: createTypeOrmCalendarRepository(dataSource),
        },
        core: core(),
        dataSource,
        rateLimit: {
          limit: 1_000,
          store: createMemoryRateLimitStore(),
          windowSeconds: 60,
        },
      });

      const root = await server.handle(davRequest(basePath, {
        headers: { depth: "0" },
        method: "PROPFIND",
      }));
      expect(root.status).toBe(207);
      expect(await root.text()).toContain(
        `${basePath}/principals/${principalId}/`,
      );
      const principal = await server.handle(davRequest(
        `${basePath}/principals/${principalId}/`,
        { headers: { depth: "0" }, method: "PROPFIND" },
      ));
      expect(principal.status).toBe(207);
      expect(await principal.text()).toContain(
        `${basePath}/calendars/${principalId}/`,
      );
      const home = await server.handle(davRequest(
        `${basePath}/calendars/${principalId}/`,
        { headers: { depth: "1" }, method: "PROPFIND" },
      ));
      expect(home.status).toBe(207);
      expect(await home.text()).toContain(collectionPath);
      const emptyCollection = await server.handle(davRequest(collectionPath, {
        headers: { depth: "1" },
        method: "PROPFIND",
      }));
      expect(emptyCollection.status).toBe(207);
      expect(await emptyCollection.text()).toContain("urn:reserbase:sync:0");

      const mainCreateBody = calendarObject({
        end: "20270110T110000Z",
        offeringId: mainOfferingId,
        sequence: 0,
        start: "20270110T100000Z",
        summary: "Matrix main booking",
        uid: "matrix-main@example.test",
      });
      const created = await server.handle(davRequest(mainObjectPath, {
        body: mainCreateBody,
        headers: {
          "content-type": "text/calendar; charset=utf-8",
          "if-none-match": "*",
        },
        method: "PUT",
      }));
      expect(created.status).toBe(201);
      const createdEtag = created.headers.get("etag");
      expect(createdEtag).toMatch(/^"[A-Za-z0-9_-]{43}"$/u);
      const afterCreate = await storedState(dataSource);
      expect(afterCreate).toMatchObject({
        bookings: [{
          cancelled: false,
          endInstant: "2027-01-10T11:00:00.000Z",
          offeringId: mainOfferingId,
          startInstant: "2027-01-10T10:00:00.000Z",
          status: "CONFIRMED",
        }],
        calendarObjects: [{
          etag: createdEtag,
          href: mainObjectPath,
          sequence: 0,
          uid: "matrix-main@example.test",
        }],
        syncChanges: [{
          deleted: false,
          etag: createdEtag,
          href: mainObjectPath,
          sequence: 1,
        }],
      });

      const duplicate = await server.handle(davRequest(`${collectionPath}different-href.ics`, {
        body: mainCreateBody
          .replace("20270110T100000Z", "20270110T140000Z")
          .replace("20270110T110000Z", "20270110T150000Z"),
        headers: { "content-type": "text/calendar", "if-none-match": "*" },
        method: "PUT",
      }));
      expect(await storedState(dataSource)).toEqual(afterCreate);
      expect(duplicate.status).toBe(409);

      const stale = await server.handle(davRequest(mainObjectPath, {
        body: mainCreateBody
          .replace("SEQUENCE:0", "SEQUENCE:1")
          .replace("20270110T100000Z", "20270110T120000Z")
          .replace("20270110T110000Z", "20270110T130000Z"),
        headers: {
          "content-type": "text/calendar",
          "if-match": "\"stale\"",
        },
        method: "PUT",
      }));
      expect(stale.status).toBe(412);
      expect(await storedState(dataSource)).toEqual(afterCreate);

      const mainUpdateBody = mainCreateBody
        .replace("SEQUENCE:0", "SEQUENCE:1")
        .replace("20270110T100000Z", "20270111T100000Z")
        .replace("20270110T110000Z", "20270111T110000Z");
      const updated = await server.handle(davRequest(mainObjectPath, {
        body: mainUpdateBody,
        headers: {
          "content-type": "text/calendar",
          "if-match": createdEtag as string,
        },
        method: "PUT",
      }));
      expect(updated.status).toBe(204);
      const updatedEtag = updated.headers.get("etag");
      expect(updatedEtag).not.toBe(createdEtag);
      const afterUpdate = await storedState(dataSource);
      expect(afterUpdate.bookings).toMatchObject([{
        endInstant: "2027-01-11T11:00:00.000Z",
        startInstant: "2027-01-11T10:00:00.000Z",
        status: "CONFIRMED",
      }]);
      expect(afterUpdate.calendarObjects).toMatchObject([{
        etag: updatedEtag,
        href: mainObjectPath,
        sequence: 1,
      }]);
      expect(afterUpdate.syncChanges).toHaveLength(2);

      const inventoryRejected = await server.handle(davRequest(
        inventoryObjectPath,
        {
          body: calendarObject({
            end: "20270111T110000Z",
            offeringId: mainOfferingId,
            sequence: 0,
            start: "20270111T100000Z",
            summary: "Matrix inventory conflict",
            uid: "matrix-inventory@example.test",
          }),
          headers: {
            "content-type": "text/calendar",
            "if-none-match": "*",
          },
          method: "PUT",
        },
      ));
      expect(inventoryRejected.status).toBe(409);
      expect(await inventoryRejected.text()).toContain(
        "inventory-capacity-conflict",
      );
      expect(await storedState(dataSource)).toEqual(afterUpdate);

      const authorizationRejected = await server.handle(davRequest(
        authorizationObjectPath,
        {
          body: calendarObject({
            end: "20270113T110000Z",
            offeringId: policyOfferingId,
            sequence: 0,
            start: "20270113T100000Z",
            summary: "Matrix authorization denial",
            uid: "matrix-authorization@example.test",
          }),
          headers: {
            "content-type": "text/calendar",
            "if-none-match": "*",
            "x-matrix-request-id": "authorization-denied",
          },
          method: "PUT",
        },
      ));
      expect(authorizationRejected.status).toBe(404);
      expect(await authorizationRejected.text()).toContain(
        "authorization-denied",
      );
      expect(await storedState(dataSource)).toEqual(afterUpdate);

      const policyCreateBody = calendarObject({
        end: "20270112T110000Z",
        offeringId: policyOfferingId,
        sequence: 0,
        start: "20270112T100000Z",
        summary: "Matrix policy booking",
        uid: "matrix-policy@example.test",
      });
      const policyCreated = await server.handle(davRequest(policyObjectPath, {
        body: policyCreateBody,
        headers: {
          "content-type": "text/calendar",
          "if-none-match": "*",
        },
        method: "PUT",
      }));
      expect(policyCreated.status).toBe(201);
      const policyEtag = policyCreated.headers.get("etag");
      const afterPolicyCreate = await storedState(dataSource);
      expect(afterPolicyCreate.bookings).toHaveLength(2);
      expect(afterPolicyCreate.calendarObjects).toHaveLength(2);
      expect(afterPolicyCreate.syncChanges).toHaveLength(3);

      const policyRejected = await server.handle(davRequest(policyObjectPath, {
        body: policyCreateBody
          .replace("SEQUENCE:0", "SEQUENCE:1")
          .replace("20270112T100000Z", "20270114T100000Z")
          .replace("20270112T110000Z", "20270114T110000Z"),
        headers: {
          "content-type": "text/calendar",
          "if-match": policyEtag as string,
        },
        method: "PUT",
      }));
      expect(policyRejected.status).toBeGreaterThanOrEqual(400);
      expect(policyRejected.status).toBeLessThan(600);
      expect(await storedState(dataSource)).toEqual(afterPolicyCreate);

      const collection = await server.handle(davRequest(collectionPath, {
        headers: { depth: "1" },
        method: "PROPFIND",
      }));
      const collectionBody = await collection.text();
      expect(collection.status).toBe(207);
      expect(collectionBody).toContain(mainObjectPath);
      expect(collectionBody).toContain(policyObjectPath);

      const query = await server.handle(davRequest(collectionPath, {
        body: '<?xml version="1.0"?><C:calendar-query '
          + 'xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:D="DAV:">'
          + "<D:prop><D:getetag/><C:calendar-data/></D:prop>"
          + "</C:calendar-query>",
        headers: { "content-type": "application/xml" },
        method: "REPORT",
      }));
      const queryBody = await query.text();
      expect(query.status).toBe(207);
      expect(queryBody).toContain(mainObjectPath);
      expect(queryBody).toContain(policyObjectPath);
      expect(queryBody).toContain("Matrix main booking");

      const multiget = await server.handle(davRequest(collectionPath, {
        body: '<?xml version="1.0"?><C:calendar-multiget '
          + 'xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:D="DAV:">'
          + "<D:prop><D:getetag/><C:calendar-data/></D:prop>"
          + `<D:href>${mainObjectPath}</D:href>`
          + "</C:calendar-multiget>",
        headers: { "content-type": "application/xml" },
        method: "REPORT",
      }));
      const multigetBody = await multiget.text();
      expect(multiget.status).toBe(207);
      expect(multigetBody).toContain(mainObjectPath);
      expect(multigetBody).not.toContain(policyObjectPath);

      const sync = await server.handle(davRequest(collectionPath, {
        body: '<?xml version="1.0"?><D:sync-collection xmlns:D="DAV:">'
          + "<D:sync-token/><D:prop><D:getetag/></D:prop>"
          + "</D:sync-collection>",
        headers: { "content-type": "application/xml" },
        method: "REPORT",
      }));
      const syncBody = await sync.text();
      expect(sync.status).toBe(207);
      expect(syncBody).toContain(mainObjectPath);
      expect(syncBody).toContain(policyObjectPath);
      const beforeDeleteToken = syncToken(syncBody);

      const deleted = await server.handle(davRequest(mainObjectPath, {
        headers: { "if-match": updatedEtag as string },
        method: "DELETE",
      }));
      expect(deleted.status).toBe(204);
      const afterDelete = await storedState(dataSource);
      expect(afterDelete.bookings).toEqual(expect.arrayContaining([
        expect.objectContaining({
          bookingId: afterUpdate.bookings[0]?.bookingId,
          cancelled: true,
          status: "CANCELLED",
        }),
      ]));
      expect(afterDelete.calendarObjects).toEqual([
        expect.objectContaining({ href: policyObjectPath }),
      ]);
      expect(afterDelete.syncChanges.at(-1)).toEqual(expect.objectContaining({
        deleted: true,
        etag: null,
        href: mainObjectPath,
        sequence: 4,
      }));

      const tombstone = await server.handle(davRequest(collectionPath, {
        body: '<?xml version="1.0"?><D:sync-collection xmlns:D="DAV:">'
          + `<D:sync-token>${beforeDeleteToken}</D:sync-token>`
          + "<D:prop><D:getetag/></D:prop></D:sync-collection>",
        headers: { "content-type": "application/xml" },
        method: "REPORT",
      }));
      const tombstoneBody = await tombstone.text();
      expect(tombstone.status).toBe(207);
      expect(tombstoneBody).toContain(mainObjectPath);
      expect(tombstoneBody).toContain(
        "<D:status>HTTP/1.1 404 Not Found</D:status>",
      );
      expect(authorizedOperationIds).toEqual([
        "booking.create",
        "booking.create",
        "booking.reschedule",
        "booking.create",
        "booking.create",
        "booking.create",
        "booking.reschedule",
        "booking.cancel",
      ]);
    } finally {
      try {
        if (dataSource?.isInitialized) await dataSource.destroy();
      } finally {
        await fixture.dispose();
      }
    }
  }, 120_000);

  test.each(matrixTargets)("migrates and retains a legacy collection on $name", async (target) => {
    const fixture = await createDatabaseFixture(target.fixtureDialect);
    let dataSource: DataSource | undefined;
    try {
      const configuration = createReserbaseDataSourceConfiguration(target.namespace(fixture));
      const calendarSyncMigration = configuration.migrations.findIndex(({ name }) => name === "CalendarSyncState0000000000025");
      if (calendarSyncMigration < 0) throw new Error("Calendar sync migration is missing from the configuration.");
      dataSource = fixture.createDataSource({
        entities: configuration.entities,
        migrations: configuration.migrations.slice(0, calendarSyncMigration + 1),
        synchronize: false,
      });
      await dataSource.initialize();
      await dataSource.runMigrations();
      await dataSource.undoLastMigration();
      await seed(dataSource);

      const context = { organizationId, principalId };
      const identity = { ...context, href: `${collectionPath}reserbase-series-${"a".repeat(43)}.ics` };
      const content = "BEGIN:VCALENDAR\r\nCALSCALE:GREGORIAN\r\nMETHOD:PUBLISH\r\nX-WR-CALNAME:Bookings\r\nEND:VCALENDAR\r\n";
      const oldEtag = '"legacy-ical"';
      const oldDate = new Date("2000-01-01T00:00:00Z");
      await dataSource.getRepository("ReserbaseCalendarObject").insert({
        ...identity, bookingId: "legacy-series-booking", content, etag: oldEtag,
        uid: "legacy-series", sequence: 0, updatedAt: oldDate,
      });
      const history = dataSource.getRepository("ReserbaseCalendarSyncChange");
      await history.insert({ ...identity, sequence: 4, etag: oldEtag, deleted: false, changedAt: oldDate });

      await dataSource.runMigrations();
      const calendar = createTypeOrmCalendarRepository(dataSource);
      const projected = await calendar.get(identity);
      expect(projected?.content).not.toContain("METHOD:");
      expect(projected?.etag).not.toBe(oldEtag);
      await expect(calendar.changes({ ...context, since: "urn:reserbase:sync:4" })).rejects.toThrow(/expired/i);
      const migrated = await calendar.changes({ ...context, initial: true });
      expect(migrated).toEqual({
        changes: [{ href: identity.href, etag: projected?.etag, deleted: false, sequence: 4 }],
        token: "urn:reserbase:sync:v2:4",
      });

      await expect(calendar.delete({ ...identity, expectedEtag: projected!.etag })).resolves.toBe(true);
      const deleted = await calendar.changes({ ...context, since: migrated.token });
      expect(deleted.changes).toMatchObject([{ href: identity.href, deleted: true, sequence: 5 }]);
      await history.update({ ...context, sequence: 5 }, { changedAt: oldDate });
      const maintenance = createTypeOrmMaintenanceJobRepository(dataSource, { actorPrincipalId: principalId });
      await expect(maintenance.deleteCalendarTombstones({ batchSize: 10, retentionSeconds: 86_400 }))
        .resolves.toMatchObject({ affected: 1 });
      await expect(calendar.changes({ ...context, since: migrated.token })).rejects.toThrow(/expired/i);
      await expect(calendar.changes({ ...context, since: deleted.token })).resolves.toEqual({
        changes: [], token: deleted.token,
      });
      await expect(calendar.changes({ ...context, initial: true })).resolves.toEqual({
        changes: [], token: deleted.token,
      });
      await dataSource.undoLastMigration();
    } finally {
      try {
        if (dataSource?.isInitialized) await dataSource.destroy();
      } finally {
        await fixture.dispose();
      }
    }
  }, 30_000);

});
