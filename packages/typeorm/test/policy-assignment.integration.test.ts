import {
  requireOrganizationContext,
  resolveInheritedPolicy,
  type InheritedValue,
  type JsonCompatibleValue,
  type PolicyAssignment,
  type PolicyOwnerKind,
  type PolicyOwnerReference,
  type ReserbaseRequestContext,
  type TrustedOrganizationContext,
} from "@reserbase/core";
import { DataSource } from "typeorm";
import { afterEach, describe, expect, test, vi } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmTenancyRepositories,
} from "../src/index.js";
import { runInTransaction } from "../src/repositories/transaction.js";

const openDataSources = new Set<DataSource>();

afterEach(async () => {
  for (const dataSource of openDataSources) {
    if (dataSource.isInitialized) {
      await dataSource.destroy();
    }
  }
  openDataSources.clear();
});

function context(organizationId: string): TrustedOrganizationContext {
  const requestContext: ReserbaseRequestContext = Object.freeze({
    principal: Object.freeze({
      kind: "principal",
      principalId: `principal-${organizationId}`,
    }),
    organizationId,
    locale: "en",
    timeZone: "UTC",
    permissions: Object.freeze([]),
    requestId: `request-${organizationId}`,
  });
  return requireOrganizationContext(requestContext);
}

function owner(
  organizationId: string,
  kind: PolicyOwnerKind,
  ownerId: string,
): PolicyOwnerReference {
  return Object.freeze({ organizationId, kind, ownerId });
}

async function createFixture() {
  const namespace = createDatabaseNamespace({
    dialect: "sqlite",
    tablePrefix: "policy_assignment_",
  });
  const configuration = createReserbaseDataSourceConfiguration(namespace);
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database: ":memory:",
    entities: [...configuration.entities],
    migrations: [...configuration.migrations],
    synchronize: configuration.synchronize,
  });
  openDataSources.add(dataSource);
  await dataSource.initialize();
  await dataSource.runMigrations();

  const repositories = createTypeOrmTenancyRepositories(dataSource);
  const contextA = context("organization-a");
  const contextB = context("organization-b");
  for (const [organizationId, displayName] of [
    ["organization-a", "Organization A"],
    ["organization-b", "Organization B"],
  ] as const) {
    await repositories.systemOrganizations.insert({
      organizationId,
      displayName,
      state: "ACTIVE",
    });
  }

  for (const activeContext of [contextA, contextB]) {
    await repositories.scopeHierarchy.createScope(activeContext, {
      scopeNodeId: "root",
      displayName: "Root",
      kind: "REGION",
      parentScopeNodeId: null,
      state: "ACTIVE",
    });
    await repositories.scopeHierarchy.createScope(activeContext, {
      scopeNodeId: "region",
      displayName: "Region",
      kind: "REGION",
      parentScopeNodeId: "root",
      state: "ACTIVE",
    });
    await repositories.scopeHierarchy.createScope(activeContext, {
      scopeNodeId: "location",
      displayName: "Location",
      kind: "LOCATION",
      parentScopeNodeId: "region",
      state: "ACTIVE",
    });
    await repositories.resources.insert(activeContext, {
      resourceId: "resource-shared",
      primaryScopeNodeId: "location",
      additionalScopeNodeIds: [],
      displayName: "Resource",
      capacity: { state: "VALUE", value: 1 },
      ownership: { kind: "ORGANIZATION" },
      state: "ACTIVE",
    });
    await repositories.services.insert(activeContext, {
      serviceId: "service-shared",
      displayName: "Service",
      state: "ACTIVE",
    });
    await repositories.serviceOfferings.insert(activeContext, {
      serviceOfferingId: "offering-shared",
      serviceId: "service-shared",
      scopeNodeId: "location",
      displayName: "Offering",
      inventoryMode: "ON_DEMAND",
      ownership: { kind: "ORGANIZATION" },
      visibility: "ORGANIZATION",
      priceDefinition: null,
      state: "ACTIVE",
    });
  }
  await repositories.scopeHierarchy.createScope(contextB, {
    scopeNodeId: "scope-b-only",
    displayName: "Scope B Only",
    kind: "LOCATION",
    parentScopeNodeId: "root",
    state: "ACTIVE",
  });
  await repositories.resources.insert(contextB, {
    resourceId: "resource-b-only",
    primaryScopeNodeId: "scope-b-only",
    additionalScopeNodeIds: [],
    displayName: "Resource B Only",
    capacity: { state: "VALUE", value: 1 },
    ownership: { kind: "ORGANIZATION" },
    state: "ACTIVE",
  });

  return { contextA, contextB, dataSource, repositories };
}

const ownerCases = [
  ["ORGANIZATION", "organization-a"],
  ["SCOPE", "root"],
  ["RESOURCE", "resource-shared"],
  ["OFFERING", "offering-shared"],
] as const;

const nestedValue = Object.freeze({
  duration: 30,
  rules: Object.freeze([
    Object.freeze({ day: "MONDAY", enabled: true }),
    null,
  ]),
});

const stateCases = [
  ["INHERIT", Object.freeze({ state: "INHERIT" }), null],
  ["VALUE", Object.freeze({ state: "VALUE", value: nestedValue }), JSON.stringify(nestedValue)],
  ["DISABLED", Object.freeze({ state: "DISABLED" }), null],
  ["UNLIMITED", Object.freeze({ state: "UNLIMITED" }), null],
] as const;

const roundTripCases = ownerCases.flatMap(([ownerKind, ownerId]) => (
  stateCases.map(([state, value, storedValue]) => ({
    ownerId,
    ownerKind,
    policyKey: `${ownerKind.toLowerCase()}-${state.toLowerCase()}`,
    state,
    storedValue,
    value,
  }))
));

describe("TypeORM policy assignment repository", () => {
  test.each(roundTripCases)(
    "round-trips $ownerKind $state without collapsing its state",
    async ({ ownerId, ownerKind, policyKey, storedValue, value }) => {
      const { contextA, dataSource, repositories } = await createFixture();
      const assignment = {
        owner: owner("organization-a", ownerKind, ownerId),
        policyKey,
        value,
      } as PolicyAssignment;

      await expect(repositories.policyAssignments.put(contextA, assignment))
        .resolves.toEqual(assignment);
      const reloaded = await repositories.policyAssignments.find(
        contextA,
        assignment.owner,
        policyKey,
      );

      expect(reloaded).toEqual(assignment);
      expect(Object.isFrozen(reloaded)).toBe(true);
      expect(Object.isFrozen(reloaded?.owner)).toBe(true);
      expect(Object.isFrozen(reloaded?.value)).toBe(true);
      const row = await dataSource.getRepository("ReserbasePolicyAssignment")
        .findOneBy({
          organizationId: "organization-a",
          ownerKind,
          ownerId,
          policyKey,
        });
      expect(row?.state).toBe(value.state);
      expect(row?.value).toBe(storedValue);
    },
  );

  test("rejects invalid or hostile values before writing a row", async () => {
    const { contextA, dataSource, repositories } = await createFixture();
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const accessor = {};
    Object.defineProperty(accessor, "secret", {
      enumerable: true,
      get: () => "not-read",
    });
    const unsafeKey = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(unsafeKey, "__proto__", {
      enumerable: true,
      value: "unsafe",
    });
    const symbolKey = { [Symbol("unsafe")]: true };
    const hostileValues: readonly unknown[] = [
      { state: "VALUE" },
      { state: "INHERIT", value: null },
      { state: "DISABLED", value: false },
      { state: "UNLIMITED", value: 1 },
      { state: "VALUE", value: accessor },
      { state: "VALUE", value: new Proxy({}, {}) },
      { state: "VALUE", value: cycle },
      { state: "VALUE", value: symbolKey },
      { state: "VALUE", value: Number.NaN },
      { state: "VALUE", value: unsafeKey },
      { state: "VALUE", value: "x".repeat(4_097) },
      { state: "VALUE", value: Array.from({ length: 65 }, () => null) },
    ];

    for (const [index, value] of hostileValues.entries()) {
      await expect(repositories.policyAssignments.put(contextA, {
        owner: owner("organization-a", "ORGANIZATION", "organization-a"),
        policyKey: `invalid-write-${index}`,
        value,
      } as never)).rejects.toBeInstanceOf(TypeError);
    }

    await expect(dataSource.getRepository("ReserbasePolicyAssignment").count({
      where: { organizationId: "organization-a" },
    })).resolves.toBe(0);
  });

  test("rejects hostile assignment wrappers without invoking them", async () => {
    const { contextA, dataSource, repositories } = await createFixture();
    let accessorReads = 0;
    let proxyReads = 0;
    const assignmentWithAccessor = {
      owner: owner("organization-a", "ORGANIZATION", "organization-a"),
      policyKey: "assignment-accessor",
    } as Record<string, unknown>;
    Object.defineProperty(assignmentWithAccessor, "value", {
      enumerable: true,
      get() {
        accessorReads += 1;
        return { state: "INHERIT" };
      },
    });
    const ownerWithAccessor = {
      kind: "ORGANIZATION",
      ownerId: "organization-a",
    } as Record<string, unknown>;
    Object.defineProperty(ownerWithAccessor, "organizationId", {
      enumerable: true,
      get() {
        accessorReads += 1;
        return "organization-a";
      },
    });
    const assignmentWithOwnerAccessor = {
      owner: ownerWithAccessor,
      policyKey: "owner-accessor",
      value: { state: "INHERIT" },
    };
    const proxyAssignment = new Proxy({
      owner: owner("organization-a", "ORGANIZATION", "organization-a"),
      policyKey: "assignment-proxy",
      value: { state: "INHERIT" },
    }, {
      get(target, property, receiver) {
        proxyReads += 1;
        return Reflect.get(target, property, receiver);
      },
    });

    for (const assignment of [
      assignmentWithAccessor,
      assignmentWithOwnerAccessor,
      proxyAssignment,
    ]) {
      await expect(repositories.policyAssignments.put(
        contextA,
        assignment as never,
      )).rejects.toBeInstanceOf(TypeError);
    }

    expect(accessorReads).toBe(0);
    expect(proxyReads).toBe(0);
    await expect(dataSource.getRepository("ReserbasePolicyAssignment").count({
      where: { organizationId: "organization-a" },
    })).resolves.toBe(0);
  });

  test("rejects invalid stored rows while rehydrating", async () => {
    const { contextA, dataSource, repositories } = await createFixture();
    const invalidRows = [
      { policyKey: "value-null", state: "VALUE", value: null },
      { policyKey: "inherit-value", state: "INHERIT", value: "null" },
      { policyKey: "malformed-json", state: "VALUE", value: "{" },
      { policyKey: "invalid-state", state: "UNKNOWN", value: null },
      { policyKey: "unsafe-json-key", state: "VALUE", value: "{\"__proto__\":1}" },
      { policyKey: " ", state: "INHERIT", value: null },
    ];
    await dataSource.query("PRAGMA ignore_check_constraints = ON");
    try {
      await dataSource.getRepository("ReserbasePolicyAssignment").insert(
        invalidRows.map((row) => ({
          organizationId: "organization-a",
          ownerKind: "ORGANIZATION",
          ownerId: "organization-a",
          ...row,
        })),
      );
    } finally {
      await dataSource.query("PRAGMA ignore_check_constraints = OFF");
    }

    for (const row of invalidRows) {
      await expect(repositories.policyAssignments.find(
        contextA,
        owner("organization-a", "ORGANIZATION", "organization-a"),
        row.policyKey,
      )).rejects.toBeInstanceOf(TypeError);
    }
  });

  test("loads an ordered tenant-scoped chain for the core resolver", async () => {
    const { contextA, contextB, dataSource, repositories } = await createFixture();
    const policyKey = "booking-window";
    const assignments = [
      [contextA, "ORGANIZATION", "organization-a", { state: "VALUE", value: 15 }],
      [contextA, "SCOPE", "root", { state: "DISABLED" }],
      [contextA, "SCOPE", "region", { state: "INHERIT" }],
      [contextA, "SCOPE", "location", { state: "UNLIMITED" }],
      [contextA, "RESOURCE", "resource-shared", { state: "INHERIT" }],
      [contextA, "OFFERING", "offering-shared", { state: "VALUE", value: 45 }],
      [contextB, "ORGANIZATION", "organization-b", { state: "VALUE", value: 900 }],
      [contextB, "SCOPE", "root", { state: "VALUE", value: 901 }],
      [contextB, "SCOPE", "region", { state: "VALUE", value: 902 }],
      [contextB, "SCOPE", "location", { state: "VALUE", value: 903 }],
      [contextB, "RESOURCE", "resource-shared", { state: "VALUE", value: 904 }],
      [contextB, "OFFERING", "offering-shared", { state: "VALUE", value: 905 }],
    ] as const;
    for (const [activeContext, ownerKind, ownerId, value] of assignments) {
      await repositories.policyAssignments.put(activeContext, {
        owner: owner(activeContext.organizationId, ownerKind, ownerId),
        policyKey,
        value: value as InheritedValue<JsonCompatibleValue>,
      });
    }

    const transaction = vi.spyOn(dataSource, "transaction");
    const resourceInput = await repositories.policyAssignments
      .loadResolutionInput(contextA, {
        policyKey,
        localOwner: { kind: "RESOURCE", ownerId: "resource-shared" },
      });
    expect(transaction.mock.calls.at(-1)?.[0]).toBe("SERIALIZABLE");
    expect(resourceInput.scopeChain.map((entry) => ({
      depth: entry.depth,
      ownerId: entry.scopeNodeId,
      state: entry.assignment?.value.state ?? null,
    }))).toEqual([
      { depth: 0, ownerId: "root", state: "DISABLED" },
      { depth: 1, ownerId: "region", state: "INHERIT" },
      { depth: 2, ownerId: "location", state: "UNLIMITED" },
    ]);
    expect(resolveInheritedPolicy(resourceInput)).toEqual({
      policyKey,
      source: { ownerKind: "SCOPE", ownerId: "location" },
      state: "UNLIMITED",
    });

    const offeringInput = await repositories.policyAssignments
      .loadResolutionInput(contextA, {
        policyKey,
        localOwner: { kind: "OFFERING", ownerId: "offering-shared" },
      });
    expect(resolveInheritedPolicy(offeringInput)).toEqual({
      policyKey,
      source: { ownerKind: "OFFERING", ownerId: "offering-shared" },
      state: "VALUE",
      value: 45,
    });

    const scopeInput = await repositories.policyAssignments
      .loadResolutionInput(contextA, { policyKey, scopeNodeId: "region" });
    expect(resolveInheritedPolicy(scopeInput)).toEqual({
      policyKey,
      source: { ownerKind: "SCOPE", ownerId: "root" },
      state: "DISABLED",
    });

    await expect(repositories.policyAssignments.loadResolutionInput(contextA, {
      policyKey,
      scopeNodeId: "scope-b-only",
    })).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
    await expect(repositories.policyAssignments.loadResolutionInput(contextA, {
      policyKey,
      localOwner: { kind: "RESOURCE", ownerId: "resource-b-only" },
    })).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
  });

  test("serializes concurrent SQLite policy-resolution reads", async () => {
    const { contextA, dataSource, repositories } = await createFixture();
    const secondRepositories = createTypeOrmTenancyRepositories(dataSource);
    const input = {
      policyKey: "concurrent-policy-read",
      scopeNodeId: "location",
    };

    const outcomes = await Promise.allSettled([
      repositories.policyAssignments.loadResolutionInput(contextA, input),
      secondRepositories.policyAssignments.loadResolutionInput(contextA, input),
    ]);

    expect(outcomes).toEqual([
      expect.objectContaining({ status: "fulfilled" }),
      expect.objectContaining({ status: "fulfilled" }),
    ]);
  });

  test("shares the SQLite transaction boundary with hierarchy writes", async () => {
    const { contextA, dataSource, repositories } = await createFixture();
    const secondRepositories = createTypeOrmTenancyRepositories(dataSource);

    const outcomes = await Promise.allSettled([
      repositories.scopeHierarchy.createScope(contextA, {
        scopeNodeId: "concurrent-scope",
        displayName: "Concurrent Scope",
        kind: "LOCATION",
        parentScopeNodeId: "root",
        state: "ACTIVE",
      }),
      secondRepositories.policyAssignments.loadResolutionInput(contextA, {
        policyKey: "hierarchy-overlap",
        scopeNodeId: "location",
      }),
    ]);

    expect(outcomes).toEqual([
      expect.objectContaining({ status: "fulfilled" }),
      expect.objectContaining({ status: "fulfilled" }),
    ]);
  });

  test("shares the SQLite transaction boundary with local-owner updates", async () => {
    const { contextA, dataSource, repositories } = await createFixture();
    const secondRepositories = createTypeOrmTenancyRepositories(dataSource);

    const outcomes = await Promise.allSettled([
      repositories.resources.update(contextA, "resource-shared", {
        primaryScopeNodeId: "region",
        additionalScopeNodeIds: [],
        displayName: "Updated Resource",
        capacity: { state: "VALUE", value: 2 },
        ownership: { kind: "ORGANIZATION" },
      }),
      secondRepositories.policyAssignments.loadResolutionInput(contextA, {
        policyKey: "resource-overlap",
        localOwner: { kind: "RESOURCE", ownerId: "resource-shared" },
      }),
    ]);

    expect(outcomes).toEqual([
      expect.objectContaining({ status: "fulfilled" }),
      expect.objectContaining({ status: "fulfilled" }),
    ]);
    const resolution = outcomes[1];
    if (resolution.status !== "fulfilled") {
      throw resolution.reason;
    }
    expect(resolution.value.scopeChain.at(-1)?.scopeNodeId).toBe("region");
  });

  test("keeps direct writes outside an unrelated SQLite rollback", async () => {
    const { contextA, dataSource, repositories } = await createFixture();
    let markStarted!: () => void;
    let releaseRollback!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const released = new Promise<void>((resolve) => {
      releaseRollback = resolve;
    });
    const rollback = runInTransaction(dataSource, async () => {
      markStarted();
      await released;
      throw new Error("controlled rollback");
    });
    await started;

    const insert = repositories.services.insert(contextA, {
      serviceId: "service-after-rollback",
      displayName: "Independent Service",
      state: "ACTIVE",
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    releaseRollback();

    await expect(rollback).rejects.toThrow("controlled rollback");
    await expect(insert).resolves.toMatchObject({
      serviceId: "service-after-rollback",
    });
    await expect(repositories.services.findById(
      contextA,
      "service-after-rollback",
    )).resolves.toMatchObject({ serviceId: "service-after-rollback" });
  });

  test("keeps direct reads outside an unrelated SQLite rollback", async () => {
    const { contextA, dataSource, repositories } = await createFixture();
    let markStarted!: () => void;
    let releaseRollback!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const released = new Promise<void>((resolve) => {
      releaseRollback = resolve;
    });
    const rollback = runInTransaction(dataSource, async (manager) => {
      await manager.getRepository("ReserbaseService").insert({
        organizationId: "organization-a",
        serviceId: "transient-service",
        displayName: "Transient Service",
        state: "ACTIVE",
      });
      markStarted();
      await released;
      throw new Error("controlled rollback");
    });
    await started;

    const read = repositories.services.findById(contextA, "transient-service");
    await new Promise<void>((resolve) => setImmediate(resolve));
    releaseRollback();

    await expect(rollback).rejects.toThrow("controlled rollback");
    await expect(read).resolves.toBeNull();
  });
});
