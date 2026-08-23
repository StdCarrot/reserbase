import * as core from "@reserbase/core";
import { DataSource } from "typeorm";
import { afterEach, describe, expect, test } from "vitest";

import * as typeormAdapter from "../src/index.js";
import { namespaceTableName } from "../src/namespace.js";

type WaitlistTarget = core.WaitlistTarget;
type WaitlistEntry = Readonly<{
  eligibility: Readonly<{ reason?: string; status: string }>;
  organizationId: string;
  promotionClaim: Readonly<{ claimId: string; claimedAt: string }> | null;
  quantity: number;
  state: string;
  target: WaitlistTarget;
  waitlistEntryId: string;
}>;
type WaitlistRepository = Readonly<{
  claimById(
    context: core.TrustedOrganizationContext,
    input: Readonly<{
      availableQuantity: number;
      claimId: string;
      target: WaitlistTarget;
      waitlistEntryId: string;
    }>,
  ): Promise<Readonly<{
    entry: WaitlistEntry;
    reservationRequest: Readonly<Record<string, unknown>>;
  }> | null>;
  claimNext(
    context: core.TrustedOrganizationContext,
    input: Readonly<{
      availableQuantity: number;
      claimId: string;
      target: WaitlistTarget;
    }>,
  ): Promise<Readonly<{
    entry: WaitlistEntry;
    reservationRequest: Readonly<Record<string, unknown>>;
  }> | null>;
  findById(
    context: core.TrustedOrganizationContext,
    waitlistEntryId: string,
  ): Promise<WaitlistEntry | null>;
  insert(
    context: core.TrustedOrganizationContext,
    entry: WaitlistEntry,
  ): Promise<WaitlistEntry>;
}>;

const coreApi = core as unknown as Record<string, unknown>;
const typeormApi = typeormAdapter as unknown as Record<string, unknown>;
const openDataSources = new Set<DataSource>();

afterEach(async () => {
  for (const dataSource of openDataSources) {
    if (dataSource.isInitialized) {
      await dataSource.destroy();
    }
  }
  openDataSources.clear();
});

function requireFunction<T extends (...arguments_: never[]) => unknown>(
  source: Record<string, unknown>,
  name: string,
): T {
  const value = source[name];
  if (typeof value !== "function") {
    throw new TypeError(`${name} export is missing.`);
  }
  return value as T;
}

function context(organizationId: string): core.TrustedOrganizationContext {
  return core.requireOrganizationContext(Object.freeze({
    principal: Object.freeze({
      kind: "principal" as const,
      principalId: "customer-shared",
    }),
    organizationId,
    locale: "en",
    timeZone: "UTC",
    permissions: Object.freeze([]),
    requestId: `request-${organizationId}`,
  }));
}

function fixedTarget(
  occurrenceId = "occurrence-finite",
  overrides: Record<string, unknown> = {},
): WaitlistTarget {
  return requireFunction<(value: Record<string, unknown>) => WaitlistTarget>(
    coreApi,
    "createFixedOccurrenceWaitlistTarget",
  )({
    kind: "FIXED_OCCURRENCE",
    serviceOfferingId: "offering-fixed",
    scopeNodeId: "location",
    occurrenceId,
    bookingSeriesId: null,
    recurrenceId: null,
    capacityState: "FINITE",
    ...overrides,
  });
}

function onDemandTarget(overrides: Record<string, unknown> = {}): WaitlistTarget {
  return requireFunction<(value: Record<string, unknown>) => WaitlistTarget>(
    coreApi,
    "createOnDemandWaitlistTarget",
  )({
    kind: "ON_DEMAND",
    serviceOfferingId: "offering-on-demand",
    scopeNodeId: "location",
    startInstant: "2026-08-10T09:00:00.000Z",
    endInstant: "2026-08-10T10:00:00.000Z",
    timeZone: "UTC",
    resourcePreferences: [{ targetKind: "RESOURCE", targetId: "room-a" }],
    ...overrides,
  });
}

function waitlistEntry(
  organizationId: string,
  waitlistEntryId: string,
  target: WaitlistTarget,
  overrides: Record<string, unknown> = {},
): WaitlistEntry {
  return requireFunction<(value: Record<string, unknown>) => WaitlistEntry>(
    coreApi,
    "createWaitlistEntry",
  )({
    organizationId,
    waitlistEntryId,
    createdByPrincipalId: "customer-shared",
    target,
    quantity: 1,
    promotionPolicy: "FIFO_HOLD",
    state: "WAITING",
    eligibility: { status: "ELIGIBLE" },
    offerExpiresAt: null,
    promotionClaim: null,
    createdAt: "2026-07-16T10:00:00.000Z",
    updatedAt: "2026-07-16T10:00:00.000Z",
    ...overrides,
  });
}

function createWaitlistRepository(dataSource: DataSource): WaitlistRepository {
  return requireFunction<(dataSource: DataSource) => WaitlistRepository>(
    typeormApi,
    "createTypeOrmWaitlistRepository",
  )(dataSource);
}

async function createFixture(prefix = "waitlist_", throughMigration?: number) {
  const namespace = typeormAdapter.createDatabaseNamespace({
    dialect: "sqlite",
    tablePrefix: prefix,
  });
  const fullConfiguration = typeormAdapter.createReserbaseDataSourceConfiguration(
    namespace,
  );
  const configuration = {
    ...fullConfiguration,
    migrations: fullConfiguration.migrations.slice(0, throughMigration),
  };
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database: ":memory:",
    entities: [...configuration.entities],
    migrations: [...configuration.migrations],
    synchronize: false,
  });
  openDataSources.add(dataSource);
  await dataSource.initialize();
  await dataSource.runMigrations();

  const tenancy = typeormAdapter.createTypeOrmTenancyRepositories(dataSource);
  const contexts = [context("organization-a"), context("organization-b")];
  for (const activeContext of contexts) {
    const suffix = activeContext.organizationId.at(-1);
    await tenancy.systemOrganizations.insert({
      organizationId: activeContext.organizationId,
      displayName: `Organization ${suffix}`,
      state: "ACTIVE",
    });
    await tenancy.scopeHierarchy.createScope(activeContext, {
      scopeNodeId: "location",
      kind: "LOCATION",
      displayName: "Location",
      parentScopeNodeId: null,
      state: "ACTIVE",
    });
    await tenancy.services.insert(activeContext, {
      serviceId: `service-${suffix}`,
      displayName: "Service",
      state: "ACTIVE",
    });
    for (const [serviceOfferingId, inventoryMode] of [
      ["offering-fixed", "FIXED_OCCURRENCE"],
      ["offering-on-demand", "ON_DEMAND"],
    ] as const) {
      await tenancy.serviceOfferings.insert(activeContext, {
        serviceOfferingId,
        serviceId: `service-${suffix}`,
        scopeNodeId: "location",
        displayName: serviceOfferingId,
        inventoryMode,
        ownership: { kind: "ORGANIZATION" },
        visibility: "ORGANIZATION",
        priceDefinition: null,
        state: "ACTIVE",
      });
    }
    await tenancy.resources.insert(activeContext, {
      resourceId: "room-a",
      primaryScopeNodeId: "location",
      displayName: "Room A",
      capacity: { state: "VALUE", value: 1 },
      ownership: { kind: "ORGANIZATION" },
      additionalScopeNodeIds: [],
      state: "ACTIVE",
    });
  }
  await tenancy.resources.insert(contexts[0] as core.TrustedOrganizationContext, {
    resourceId: "organization-a-private-room",
    primaryScopeNodeId: "location",
    displayName: "Private room",
    capacity: { state: "VALUE", value: 1 },
    ownership: { kind: "ORGANIZATION" },
    additionalScopeNodeIds: [],
    state: "ACTIVE",
  });
  await dataSource.getRepository("ReserbasePrincipal").insert({
    principalId: "customer-shared",
    kind: "principal",
  });
  await dataSource.getRepository("ReserbaseBookingSeries").insert({
    organizationId: "organization-a",
    bookingSeriesId: "series-summer",
    serviceOfferingId: "offering-fixed",
    scopeNodeId: "location",
    createdByPrincipalId: "customer-shared",
    firstRecurrenceId: "20260803T090000Z",
    lastRecurrenceId: "20260831T090000Z",
    firstLocalDate: "2026-08-03",
    localStartTime: "09:00",
    durationMinutes: 60,
    timeZone: "UTC",
    recurrenceRule: "{}",
    limitsSnapshot: "{}",
    exclusions: "[]",
    createdAt: new Date("2026-07-16T09:00:00.000Z"),
    updatedAt: new Date("2026-07-16T09:00:00.000Z"),
  });
  for (const organizationId of ["organization-a", "organization-b"]) {
    await dataSource.getRepository("ReserbaseOccurrence").insert([{
      organizationId,
      occurrenceId: "occurrence-finite",
      serviceOfferingId: "offering-fixed",
      scopeNodeId: "location",
      startAt: new Date("2026-08-03T09:00:00.000Z"),
      endAt: new Date("2026-08-03T10:00:00.000Z"),
      timeZone: "UTC",
      state: "PUBLISHED",
      capacityState: "FINITE",
      capacity: 10,
      reservedQuantity: 10,
    }, {
      organizationId,
      occurrenceId: "occurrence-forged",
      serviceOfferingId: "offering-fixed",
      scopeNodeId: "location",
      startAt: new Date("2026-08-05T09:00:00.000Z"),
      endAt: new Date("2026-08-05T10:00:00.000Z"),
      timeZone: "UTC",
      state: "PUBLISHED",
      capacityState: "FINITE",
      capacity: 10,
      reservedQuantity: 10,
    }, {
      organizationId,
      occurrenceId: "occurrence-unlimited",
      serviceOfferingId: "offering-fixed",
      scopeNodeId: "location",
      startAt: new Date("2026-08-04T09:00:00.000Z"),
      endAt: new Date("2026-08-04T10:00:00.000Z"),
      timeZone: "UTC",
      state: "PUBLISHED",
      capacityState: "UNLIMITED",
      capacity: null,
      reservedQuantity: null,
    }]);
  }
  await dataSource.getRepository("ReserbaseBooking").insert({
    organizationId: "organization-a",
    bookingId: "series-current-booking",
    serviceOfferingId: "offering-fixed",
    scopeNodeId: "location",
    createdByPrincipalId: "customer-shared",
    occurrenceId: "occurrence-finite",
    bookingSeriesId: "series-summer",
    recurrenceId: "20260803T090000Z",
    startAt: new Date("2026-08-03T09:00:00.000Z"),
    endAt: new Date("2026-08-03T10:00:00.000Z"),
    timeZone: "UTC",
    partySize: 1,
    participantIds: "[]",
    status: "CONFIRMED",
    policySnapshot: "{}",
    priceSnapshot: "{}",
    unmetRequirements: "[]",
    holdExpiresAt: null,
    cancelledAt: null,
    cancelledByPrincipalId: null,
    cancellationReason: null,
    completedAt: null,
    completedByPrincipalId: null,
    externalIdentifiers: "{}",
    metadata: "{}",
    createdAt: new Date("2026-07-16T09:00:00.000Z"),
    updatedAt: new Date("2026-07-16T09:00:00.000Z"),
  });

  return {
    configuration,
    contextA: contexts[0] as core.TrustedOrganizationContext,
    contextB: contexts[1] as core.TrustedOrganizationContext,
    dataSource,
    namespace,
    repository: createWaitlistRepository(dataSource),
  };
}

describe("TypeORM waitlist repository", () => {
  test("persists fixed and exact on-demand targets with tenant isolation", async () => {
    const fixture = await createFixture();
    const fixedA = waitlistEntry(
      "organization-a",
      "same-entry",
      fixedTarget(),
    );
    const onDemandB = waitlistEntry(
      "organization-b",
      "same-entry",
      onDemandTarget(),
      { promotionPolicy: "MANUAL", quantity: 2 },
    );

    await expect(fixture.repository.insert(fixture.contextA, fixedA))
      .resolves.toEqual(fixedA);
    await expect(fixture.repository.insert(fixture.contextB, onDemandB))
      .resolves.toEqual(onDemandB);
    await expect(fixture.repository.findById(fixture.contextA, "same-entry"))
      .resolves.toEqual(fixedA);
    await expect(fixture.repository.findById(fixture.contextB, "same-entry"))
      .resolves.toEqual(onDemandB);
    await expect(fixture.repository.insert(fixture.contextB, fixedA))
      .rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
    const crossTenantPreference = onDemandTarget({
      resourcePreferences: [{
        targetKind: "RESOURCE",
        targetId: "organization-a-private-room",
      }],
    });
    await expect(fixture.repository.insert(
      fixture.contextB,
      waitlistEntry(
        "organization-b",
        "entry-cross-resource",
        crossTenantPreference,
      ),
    )).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
  });

  test("claims stable FIFO candidates that fit without ineligible head blocking", async () => {
    const fixture = await createFixture();
    const target = fixedTarget();
    for (const value of [
      waitlistEntry("organization-a", "entry-ineligible", target, {
        createdAt: "2026-07-16T09:58:00.000Z",
        updatedAt: "2026-07-16T09:58:00.000Z",
        eligibility: { status: "INELIGIBLE", reason: "MEMBERSHIP_EXPIRED" },
      }),
      waitlistEntry("organization-a", "entry-manual", target, {
        createdAt: "2026-07-16T09:57:00.000Z",
        updatedAt: "2026-07-16T09:57:00.000Z",
        promotionPolicy: "MANUAL",
      }),
      waitlistEntry("organization-a", "entry-too-large", target, {
        createdAt: "2026-07-16T09:59:00.000Z",
        updatedAt: "2026-07-16T09:59:00.000Z",
        quantity: 4,
      }),
      waitlistEntry("organization-a", "entry-b", target),
      waitlistEntry("organization-a", "entry-a", target),
    ]) {
      await fixture.repository.insert(fixture.contextA, value);
    }

    const first = await fixture.repository.claimNext(
      fixture.contextA,
      core.createWaitlistPromotionClaimInput({
      target,
      availableQuantity: 2,
      claimId: "claim-first",
      }),
    );
    expect(first?.entry.waitlistEntryId).toBe("entry-a");
    expect(first?.entry.promotionClaim).toEqual(expect.objectContaining({
      claimId: "claim-first",
    }));
    expect(first?.reservationRequest).toEqual(expect.objectContaining({
      waitlistEntryId: "entry-a",
      quantity: 1,
      target,
    }));
    expect(first?.reservationRequest).not.toHaveProperty("payment");
    expect(first?.reservationRequest).not.toHaveProperty("notification");

    const second = await fixture.repository.claimNext(
      fixture.contextA,
      core.createWaitlistPromotionClaimInput({
      target,
      availableQuantity: 2,
      claimId: "claim-second",
      }),
    );
    expect(second?.entry.waitlistEntryId).toBe("entry-b");
    await expect(fixture.repository.findById(
      fixture.contextA,
      "entry-too-large",
    )).resolves.toEqual(expect.objectContaining({
      eligibility: {
        status: "INELIGIBLE",
        reason: "PARTY_SIZE_EXCEEDS_AVAILABLE_CAPACITY",
      },
    }));
  });

  test("claims MANUAL policy entries only through an explicit identifier", async () => {
    const fixture = await createFixture();
    const target = fixedTarget();
    await fixture.repository.insert(fixture.contextA, waitlistEntry(
      "organization-a",
      "entry-manual",
      target,
      { promotionPolicy: "MANUAL" },
    ));

    await expect(fixture.repository.claimNext(fixture.contextA,
      core.createWaitlistPromotionClaimInput({
      target,
      availableQuantity: 1,
      claimId: "claim-automatic",
      }),
    )).resolves.toBeNull();
    await expect(fixture.repository.claimById(fixture.contextA,
      core.createWaitlistPromotionClaimByIdInput({
      target,
      waitlistEntryId: "entry-manual",
      availableQuantity: 1,
      claimId: "claim-manager-selected",
      }),
    )).resolves.toEqual(expect.objectContaining({
      entry: expect.objectContaining({
        waitlistEntryId: "entry-manual",
        promotionClaim: expect.objectContaining({
          claimId: "claim-manager-selected",
        }),
      }),
    }));
  });

  test("reconsiders a transient party-size reason when more capacity is available", async () => {
    const fixture = await createFixture();
    const target = fixedTarget();
    await fixture.repository.insert(fixture.contextA, waitlistEntry(
      "organization-a",
      "entry-four",
      target,
      { quantity: 4 },
    ));

    await expect(fixture.repository.claimNext(fixture.contextA,
      core.createWaitlistPromotionClaimInput({
      target,
      availableQuantity: 1,
      claimId: "claim-too-small",
      }),
    )).resolves.toBeNull();
    await expect(fixture.repository.findById(fixture.contextA, "entry-four"))
      .resolves.toEqual(expect.objectContaining({
        eligibility: {
          status: "INELIGIBLE",
          reason: "PARTY_SIZE_EXCEEDS_AVAILABLE_CAPACITY",
        },
      }));

    await expect(fixture.repository.claimNext(fixture.contextA,
      core.createWaitlistPromotionClaimInput({
      target,
      availableQuantity: 4,
      claimId: "claim-now-fits",
      }),
    )).resolves.toEqual(expect.objectContaining({
      entry: expect.objectContaining({
        waitlistEntryId: "entry-four",
        eligibility: { status: "ELIGIBLE" },
        promotionClaim: expect.objectContaining({ claimId: "claim-now-fits" }),
      }),
    }));
  });

  test("requires the stored booking series in the active organization", async () => {
    const fixture = await createFixture();
    const target = fixedTarget("occurrence-finite", {
      bookingSeriesId: "series-summer",
      recurrenceId: "20260803T090000Z",
    });
    await expect(fixture.repository.insert(
      fixture.contextA,
      waitlistEntry("organization-a", "entry-series", target),
    )).resolves.toEqual(expect.objectContaining({
      target: expect.objectContaining({
        bookingSeriesId: "series-summer",
        recurrenceId: "20260803T090000Z",
      }),
    }));
    await expect(fixture.repository.insert(
      fixture.contextB,
      waitlistEntry("organization-b", "entry-series", target),
    )).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
  });

  test("requires an active booking to own the exact series occurrence tuple", async () => {
    const fixture = await createFixture();
    const exactTarget = fixedTarget("occurrence-finite", {
      bookingSeriesId: "series-summer",
      recurrenceId: "20260803T090000Z",
    });
    await expect(fixture.repository.insert(
      fixture.contextA,
      waitlistEntry("organization-a", "entry-exact-tuple", exactTarget),
    )).resolves.toEqual(expect.objectContaining({ target: exactTarget }));

    const forgedTarget = fixedTarget("occurrence-forged", {
      bookingSeriesId: "series-summer",
      recurrenceId: "20260803T090000Z",
    });
    await expect(fixture.repository.insert(
      fixture.contextA,
      waitlistEntry("organization-a", "entry-forged-tuple", forgedTarget),
    )).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });

    await fixture.dataSource.getRepository("ReserbaseBooking").update({
      organizationId: "organization-a",
      bookingId: "series-current-booking",
    }, {
      status: "CANCELLED",
      cancelledAt: new Date("2026-07-16T10:00:00.000Z"),
      cancelledByPrincipalId: "customer-shared",
      cancellationReason: "Replaced",
      updatedAt: new Date("2026-07-16T10:00:00.000Z"),
    });
    await expect(fixture.repository.insert(
      fixture.contextA,
      waitlistEntry("organization-a", "entry-stale-tuple", exactTarget),
    )).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
  });

  test("protects one entry from duplicate simultaneous promotion claims", async () => {
    const fixture = await createFixture();
    const target = onDemandTarget();
    await fixture.repository.insert(
      fixture.contextA,
      waitlistEntry("organization-a", "entry-only", target),
    );

    const claims = await Promise.all([
      fixture.repository.claimNext(fixture.contextA,
        core.createWaitlistPromotionClaimInput({
        target,
        availableQuantity: 1,
        claimId: "claim-a",
        }),
      ),
      fixture.repository.claimNext(fixture.contextA,
        core.createWaitlistPromotionClaimInput({
        target,
        availableQuantity: 1,
        claimId: "claim-b",
        }),
      ),
    ]);
    expect(claims.filter((claim) => claim !== null)).toHaveLength(1);
    expect(claims.filter((claim) => claim === null)).toHaveLength(1);
    await expect(fixture.repository.findById(fixture.contextA, "entry-only"))
      .resolves.toEqual(expect.objectContaining({
        promotionClaim: expect.objectContaining({
          claimId: expect.stringMatching(/^claim-[ab]$/),
        }),
      }));
  });

  test("rejects persisted capacity waitlists for authoritative unlimited occurrences", async () => {
    const fixture = await createFixture();
    const target = fixedTarget("occurrence-unlimited");
    await expect(fixture.repository.insert(
      fixture.contextA,
      waitlistEntry("organization-a", "entry-unlimited", target),
    )).rejects.toMatchObject({ code: "WAITLIST_NOT_AVAILABLE" });
  });

  test("applies and exactly reverses migration 9", async () => {
    const fixture = await createFixture("waitlist_migration_", 10);
    expect(fixture.configuration.migrations.at(-2)?.name)
      .toMatch(/0000000000009$/);
    const tableName = namespaceTableName(fixture.namespace, "waitlist_entry");
    const columns = await fixture.dataSource.query(
      `PRAGMA table_info("${tableName}")`,
    ) as Array<{ name: string; pk: number }>;
    expect(columns.map(({ name }) => name)).toEqual([
      "organization_id",
      "waitlist_entry_id",
      "created_by_principal_id",
      "service_offering_id",
      "scope_node_id",
      "target_kind",
      "occurrence_id",
      "booking_series_id",
      "recurrence_id",
      "start_at",
      "end_at",
      "time_zone",
      "resource_preferences",
      "quantity",
      "promotion_policy",
      "state",
      "eligibility_status",
      "eligibility_reason",
      "offer_expires_at",
      "promotion_claim_id",
      "promotion_claimed_at",
      "created_at",
      "updated_at",
    ]);
    expect(columns.filter(({ pk }) => pk > 0).map(({ name }) => name))
      .toEqual(["organization_id", "waitlist_entry_id"]);

    await fixture.dataSource.undoLastMigration();
    await expect(fixture.dataSource.query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
      [tableName],
    )).resolves.toHaveLength(1);
    await fixture.dataSource.undoLastMigration();
    const remaining = await fixture.dataSource.query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
      [tableName],
    ) as unknown[];
    expect(remaining).toEqual([]);
  });
});
