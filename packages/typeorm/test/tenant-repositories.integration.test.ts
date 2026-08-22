import {
  requireOrganizationContext,
  type PolicyOwnerReference,
  type ReserbaseRequestContext,
  type ScopeHierarchyRepository,
  type ScopeRepository,
  type TrustedOrganizationContext,
} from "@reserbase/core";
import { createTenantIsolationContractCases } from "@reserbase/testing";
import {
  DataSource,
  type EntityManager,
  type Logger,
  type ObjectLiteral,
  type Repository,
} from "typeorm";
import { afterEach, describe, expect, test, vi } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmTenancyRepositories,
  type TypeOrmTenancyRepositories,
} from "../src/index.js";

const openDataSources = new Set<DataSource>();

afterEach(async () => {
  for (const dataSource of openDataSources) {
    if (dataSource.isInitialized) {
      await dataSource.destroy();
    }
  }
  openDataSources.clear();
});

function compileTimeRepositoryOmissions(
  repositories: TypeOrmTenancyRepositories,
  scopes: ScopeRepository,
  context: TrustedOrganizationContext,
): void {
  void repositories.systemOrganizations.findById("organization-one");
  void repositories.currentOrganization.findCurrent(context);
  void repositories.memberships.findById(context, "membership-one");
  void repositories.scopeHierarchy.managerCanManageScope(context, "scope-one");

  // @ts-expect-error Principal persistence is global and not a tenant repository.
  void repositories.principals;
  // @ts-expect-error Scope creation belongs to the hierarchy adapter.
  void scopes.insert(context, { scopeNodeId: "scope-one" });
  // @ts-expect-error Scope parent changes belong to the hierarchy adapter.
  void scopes.update(context, "scope-one", { parentScopeNodeId: null });
  // @ts-expect-error Scope moves belong to the hierarchy adapter.
  void scopes.move(context, "scope-one", null);
}

void compileTimeRepositoryOmissions;

function requestContext(
  organizationId: string,
  requestId = `request-${organizationId}`,
): ReserbaseRequestContext {
  return Object.freeze({
    principal: Object.freeze({
      kind: "principal" as const,
      principalId: "principal-shared",
    }),
    organizationId,
    locale: "en",
    timeZone: "UTC",
    permissions: Object.freeze([]),
    requestId,
  });
}

function context(organizationId: string): TrustedOrganizationContext {
  return requireOrganizationContext(requestContext(organizationId));
}

async function createFixture() {
  const queries: string[] = [];
  const logger: Logger = {
    logQuery(query) {
      queries.push(query);
    },
    logQueryError() {},
    logQuerySlow() {},
    logSchemaBuild() {},
    logMigration() {},
    log() {},
  };
  const namespace = createDatabaseNamespace({
    dialect: "sqlite",
    tablePrefix: "tenant_repository_",
  });
  const configuration = createReserbaseDataSourceConfiguration(namespace);
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database: ":memory:",
    entities: [...configuration.entities],
    migrations: [...configuration.migrations],
    synchronize: configuration.synchronize,
    logging: ["query"],
    logger,
  });
  openDataSources.add(dataSource);
  await dataSource.initialize();
  await dataSource.runMigrations();

  const initialize = vi.spyOn(dataSource, "initialize");
  const repositories = createTypeOrmTenancyRepositories(dataSource);
  expect(initialize).not.toHaveBeenCalled();
  expect(repositories.dataSource).toBe(dataSource);

  await repositories.systemOrganizations.insert({
    organizationId: "organization-a",
    displayName: "Organization A",
    state: "ACTIVE",
  });
  await repositories.systemOrganizations.insert({
    organizationId: "organization-b",
    displayName: "Organization B",
    state: "ACTIVE",
  });
  await dataSource.getRepository("ReserbasePrincipal").insert([
    { principalId: "principal-shared", kind: "principal" },
    { principalId: "principal-other", kind: "principal" },
  ]);

  for (const organizationId of ["organization-a", "organization-b"]) {
    await seedScope(dataSource, organizationId, "scope-shared");
  }
  await seedScope(dataSource, "organization-b", "scope-b-only");

  return {
    dataSource,
    repositories,
    queries,
    contextA: context("organization-a"),
    contextB: context("organization-b"),
  };
}

async function seedScope(
  dataSource: DataSource,
  organizationId: string,
  scopeNodeId: string,
) {
  await dataSource.transaction(async (manager) => {
    await manager.getRepository("ReserbaseScopeNode").insert({
      organizationId,
      scopeNodeId,
      displayName: `${organizationId}-${scopeNodeId}`,
      kind: "LOCATION",
      parentScopeNodeId: null,
      state: "ACTIVE",
    });
    await manager.getRepository("ReserbaseScopeAncestry").insert({
      organizationId,
      ancestorScopeNodeId: scopeNodeId,
      descendantScopeNodeId: scopeNodeId,
      depth: 0,
    });
  });
}

function resourceInput(resourceId: string) {
  return {
    resourceId,
    primaryScopeNodeId: "scope-shared",
    additionalScopeNodeIds: [] as string[],
    displayName: resourceId,
    capacity: { state: "VALUE" as const, value: 1 },
    ownership: { kind: "ORGANIZATION" as const },
    state: "ACTIVE" as const,
  };
}

function poolInput(resourcePoolId: string, resourceIds: readonly string[]) {
  return {
    resourcePoolId,
    displayName: resourcePoolId,
    resourceIds,
    state: "ACTIVE" as const,
  };
}

function serviceInput(serviceId: string) {
  return {
    serviceId,
    displayName: serviceId,
    state: "ACTIVE" as const,
  };
}

function offeringInput(serviceOfferingId: string, serviceId: string) {
  return {
    serviceOfferingId,
    serviceId,
    scopeNodeId: "scope-shared",
    displayName: serviceOfferingId,
    inventoryMode: "ON_DEMAND" as const,
    ownership: { kind: "ORGANIZATION" as const },
    visibility: "ORGANIZATION" as const,
    priceDefinition: null,
    state: "ACTIVE" as const,
  };
}

function owner(
  organizationId: string,
  kind: PolicyOwnerReference["kind"],
  ownerId: string,
): PolicyOwnerReference {
  return Object.freeze({ organizationId, kind, ownerId });
}

async function seedSharedFamilies(
  fixture: Awaited<ReturnType<typeof createFixture>>,
) {
  const { repositories, contextA, contextB } = fixture;
  for (const activeContext of [contextA, contextB]) {
    await repositories.memberships.insert(activeContext, {
      membershipId: "membership-shared",
      principalId: "principal-shared",
      roles: ["EMPLOYEE"],
      assignedScopeNodeIds: [],
      permissionIds: [],
      state: "ACTIVE",
    });
    await repositories.resources.insert(activeContext, resourceInput("resource-shared"));
    await repositories.resourcePools.insert(
      activeContext,
      poolInput("pool-shared", ["resource-shared"]),
    );
    await repositories.services.insert(activeContext, serviceInput("service-shared"));
    await repositories.serviceOfferings.insert(
      activeContext,
      offeringInput("offering-shared", "service-shared"),
    );
    await repositories.policyAssignments.put(activeContext, {
      owner: owner(activeContext.organizationId, "RESOURCE", "resource-shared"),
      policyKey: "capacity-policy",
      value: { state: "VALUE", value: 1 },
    });
  }

  await repositories.memberships.insert(contextB, {
    membershipId: "membership-b-only",
    principalId: "principal-other",
    roles: ["EMPLOYEE"],
    assignedScopeNodeIds: [],
    permissionIds: [],
    state: "ACTIVE",
  });
  await repositories.resources.insert(contextB, resourceInput("resource-b-only"));
  await repositories.resourcePools.insert(
    contextB,
    poolInput("pool-b-only", ["resource-b-only"]),
  );
  await repositories.services.insert(contextB, serviceInput("service-b-only"));
  await repositories.serviceOfferings.insert(
    contextB,
    offeringInput("offering-b-only", "service-b-only"),
  );
}

function tenantObservation(
  value: { readonly organizationId: string } | null,
  identifier: string,
) {
  return value === null
    ? null
    : { organizationId: value.organizationId, identifier };
}

const tenantIsolationCases = createTenantIsolationContractCases({
  name: "TypeORM SQLite",
  createFixture,
  contexts: ({ contextA, contextB }) => ({
    first: contextA,
    second: contextB,
    absent: context("organization-absent"),
  }),
  organizations: {
    organizationIds: ["organization-a", "organization-b"],
    currentAdapter: ({ repositories }) => repositories.currentOrganization,
    findCurrent: ({ repositories }, activeContext) => (
      repositories.currentOrganization.findCurrent(activeContext)
    ),
    findSystem: ({ repositories }, organizationId) => (
      repositories.systemOrganizations.findById(organizationId)
    ),
  },
  childFamilies: [
    {
      name: "scope",
      sharedIdentifier: "scope-shared",
      prepare: seedSharedFamilies,
      read: async ({ repositories }, activeContext) => tenantObservation(
        await repositories.scopes.findById(activeContext, "scope-shared"),
        "scope-shared",
      ),
    },
    {
      name: "membership",
      sharedIdentifier: "membership-shared",
      prepare: seedSharedFamilies,
      read: async ({ repositories }, activeContext) => tenantObservation(
        await repositories.memberships.findById(activeContext, "membership-shared"),
        "membership-shared",
      ),
    },
    {
      name: "resource",
      sharedIdentifier: "resource-shared",
      prepare: seedSharedFamilies,
      read: async ({ repositories }, activeContext) => tenantObservation(
        await repositories.resources.findById(activeContext, "resource-shared"),
        "resource-shared",
      ),
    },
    {
      name: "resource pool",
      sharedIdentifier: "pool-shared",
      prepare: seedSharedFamilies,
      read: async ({ repositories }, activeContext) => tenantObservation(
        await repositories.resourcePools.findById(activeContext, "pool-shared"),
        "pool-shared",
      ),
    },
    {
      name: "service",
      sharedIdentifier: "service-shared",
      prepare: seedSharedFamilies,
      read: async ({ repositories }, activeContext) => tenantObservation(
        await repositories.services.findById(activeContext, "service-shared"),
        "service-shared",
      ),
    },
    {
      name: "offering",
      sharedIdentifier: "offering-shared",
      prepare: seedSharedFamilies,
      read: async ({ repositories }, activeContext) => tenantObservation(
        await repositories.serviceOfferings.findById(activeContext, "offering-shared"),
        "offering-shared",
      ),
    },
    {
      name: "policy assignment",
      sharedIdentifier: "RESOURCE:resource-shared:capacity-policy",
      prepare: seedSharedFamilies,
      read: async ({ repositories }, activeContext) => {
        const assignment = await repositories.policyAssignments.find(
          activeContext,
          owner(activeContext.organizationId, "RESOURCE", "resource-shared"),
          "capacity-policy",
        );
        return assignment === null
          ? null
          : {
              organizationId: assignment.owner.organizationId,
              identifier: "RESOURCE:resource-shared:capacity-policy",
            };
      },
    },
  ],
});

async function expectTenantNotFound(operation: Promise<unknown>) {
  await expect(operation).rejects.toMatchObject({
    name: "StableError",
    code: "TENANT_RECORD_NOT_FOUND",
  });
}

function interposeDeactivation(repository: Repository<ObjectLiteral>) {
  const update = repository.update.bind(repository);
  return vi.spyOn(repository, "update").mockImplementationOnce(async (
    criteria,
    partialEntity,
  ) => {
    await update(criteria, { state: "INACTIVE" });
    return update(criteria, partialEntity);
  });
}

type LifecycleUpdateFixture = Awaited<ReturnType<typeof createFixture>>;
type LifecycleRecord = Readonly<{ state: "ACTIVE" | "INACTIVE" }>;
type LifecycleUpdateCase = readonly [
  label: string,
  entityName: string,
  update: (fixture: LifecycleUpdateFixture) => Promise<LifecycleRecord>,
  read: (fixture: LifecycleUpdateFixture) => Promise<LifecycleRecord | null>,
];

const lifecycleUpdateCases: readonly LifecycleUpdateCase[] = [
  [
    "scope",
    "ReserbaseScopeNode",
    ({ repositories, contextA }) => repositories.scopes.updateDetails(
      contextA,
      "scope-shared",
      { displayName: "scope-updated" },
    ),
    ({ repositories, contextA }) => repositories.scopes.findById(
      contextA,
      "scope-shared",
    ),
  ],
  [
    "membership",
    "ReserbaseMembership",
    ({ repositories, contextA }) => repositories.memberships.update(
      contextA,
      "membership-shared",
      { roles: ["CUSTOMER"], assignedScopeNodeIds: [], permissionIds: [] },
    ),
    ({ repositories, contextA }) => repositories.memberships.findById(
      contextA,
      "membership-shared",
    ),
  ],
  [
    "resource",
    "ReserbaseResource",
    ({ repositories, contextA }) => repositories.resources.update(
      contextA,
      "resource-shared",
      {
        primaryScopeNodeId: "scope-shared",
        additionalScopeNodeIds: [],
        displayName: "resource-updated",
        capacity: { state: "VALUE", value: 2 },
        ownership: { kind: "ORGANIZATION" },
      },
    ),
    ({ repositories, contextA }) => repositories.resources.findById(
      contextA,
      "resource-shared",
    ),
  ],
  [
    "resource pool",
    "ReserbaseResourcePool",
    ({ repositories, contextA }) => repositories.resourcePools.update(
      contextA,
      "pool-shared",
      { displayName: "pool-updated", resourceIds: ["resource-shared"] },
    ),
    ({ repositories, contextA }) => repositories.resourcePools.findById(
      contextA,
      "pool-shared",
    ),
  ],
  [
    "service offering",
    "ReserbaseServiceOffering",
    ({ repositories, contextA }) => repositories.serviceOfferings.update(
      contextA,
      "offering-shared",
      {
        serviceId: "service-shared",
        scopeNodeId: "scope-shared",
        displayName: "offering-updated",
        inventoryMode: "FIXED_OCCURRENCE",
        ownership: { kind: "ORGANIZATION" },
        visibility: "ORGANIZATION",
        priceDefinition: null,
      },
    ),
    ({ repositories, contextA }) => repositories.serviceOfferings.findById(
      contextA,
      "offering-shared",
    ),
  ],
];

describe("tenant-scoped TypeORM repositories", () => {
  test.each(tenantIsolationCases)("$name", async ({ run }) => {
    await run();
  });

  test("separates system organization persistence from current organization access", async () => {
    const { repositories, contextA } = await createFixture();

    await expect(repositories.systemOrganizations.findById("organization-a"))
      .resolves.toMatchObject({ displayName: "Organization A" });
    await expect(repositories.systemOrganizations.findById("organization-b"))
      .resolves.toMatchObject({ displayName: "Organization B" });
    await expect(repositories.currentOrganization.findCurrent(contextA))
      .resolves.toMatchObject({ organizationId: "organization-a" });
    await expect(repositories.currentOrganization.findCurrent(
      context("organization-absent"),
    )).resolves.toBeNull();

    await expect(repositories.currentOrganization.updateCurrent(contextA, {
      displayName: "Organization A updated",
    })).resolves.toMatchObject({
      organizationId: "organization-a",
      displayName: "Organization A updated",
    });
    await expect(repositories.systemOrganizations.findById("organization-b"))
      .resolves.toMatchObject({ displayName: "Organization B" });
  });

  test("resolves reused child identifiers only inside the trusted organization", async () => {
    const fixture = await createFixture();
    await seedSharedFamilies(fixture);
    const { repositories, contextA, contextB } = fixture;

    await expect(repositories.scopes.findById(contextA, "scope-shared"))
      .resolves.toMatchObject({
        organizationId: "organization-a",
        displayName: "organization-a-scope-shared",
      });
    await expect(repositories.memberships.findById(contextA, "membership-shared"))
      .resolves.toMatchObject({ organizationId: "organization-a" });
    await expect(repositories.resources.findById(contextA, "resource-shared"))
      .resolves.toMatchObject({ organizationId: "organization-a" });
    await expect(repositories.resourcePools.findById(contextA, "pool-shared"))
      .resolves.toMatchObject({ organizationId: "organization-a" });
    await expect(repositories.services.findById(contextA, "service-shared"))
      .resolves.toMatchObject({ organizationId: "organization-a" });
    await expect(repositories.serviceOfferings.findById(contextA, "offering-shared"))
      .resolves.toMatchObject({ organizationId: "organization-a" });
    await expect(repositories.policyAssignments.find(
      contextA,
      owner("organization-a", "RESOURCE", "resource-shared"),
      "capacity-policy",
    )).resolves.toMatchObject({
      owner: { organizationId: "organization-a" },
      value: { state: "VALUE", value: 1 },
    });

    await repositories.scopes.updateDetails(contextB, "scope-shared", {
      displayName: "Organization B scope",
    });
    await expect(repositories.scopes.findById(contextA, "scope-shared"))
      .resolves.toMatchObject({ displayName: "organization-a-scope-shared" });
  });

  test("normalizes absent and cross-organization child identifiers", async () => {
    const fixture = await createFixture();
    await seedSharedFamilies(fixture);
    const { repositories, contextA } = fixture;

    const reads = [
      repositories.scopes.findById(contextA, "scope-b-only"),
      repositories.memberships.findById(contextA, "membership-b-only"),
      repositories.resources.findById(contextA, "resource-b-only"),
      repositories.resourcePools.findById(contextA, "pool-b-only"),
      repositories.services.findById(contextA, "service-b-only"),
      repositories.serviceOfferings.findById(contextA, "offering-b-only"),
    ];
    for (const read of reads) {
      await expect(read).resolves.toBeNull();
    }

    await expectTenantNotFound(repositories.memberships.update(
      contextA,
      "membership-b-only",
      { roles: ["CUSTOMER"], assignedScopeNodeIds: [], permissionIds: [] },
    ));
    await expectTenantNotFound(repositories.memberships.update(
      contextA,
      "membership-absent",
      { roles: ["CUSTOMER"], assignedScopeNodeIds: [], permissionIds: [] },
    ));
    await expectTenantNotFound(repositories.resources.deactivate(
      contextA,
      "resource-b-only",
    ));
    await expectTenantNotFound(repositories.resources.deactivate(
      contextA,
      "resource-absent",
    ));
    await expectTenantNotFound(repositories.resourcePools.deactivate(
      contextA,
      "pool-b-only",
    ));
    await expectTenantNotFound(repositories.services.deactivate(
      contextA,
      "service-b-only",
    ));
    await expectTenantNotFound(repositories.serviceOfferings.deactivate(
      contextA,
      "offering-b-only",
    ));
    await expectTenantNotFound(repositories.scopes.updateDetails(
      contextA,
      "scope-b-only",
      { displayName: "Hidden" },
    ));
  });

  test("rejects cross-organization relations without partial association updates", async () => {
    const fixture = await createFixture();
    await seedSharedFamilies(fixture);
    const { repositories, contextA } = fixture;

    await expectTenantNotFound(repositories.memberships.insert(contextA, {
      membershipId: "membership-cross-scope",
      principalId: "principal-shared",
      roles: ["MANAGER"],
      assignedScopeNodeIds: ["scope-b-only"],
      permissionIds: [],
      state: "ACTIVE",
    }));
    await expectTenantNotFound(repositories.resources.insert(
      contextA,
      { ...resourceInput("resource-cross-scope"), primaryScopeNodeId: "scope-b-only" },
    ));
    await expectTenantNotFound(repositories.resources.update(
      contextA,
      "resource-shared",
      {
        primaryScopeNodeId: "scope-shared",
        additionalScopeNodeIds: ["scope-b-only"],
        displayName: "must roll back",
        capacity: { state: "VALUE", value: 2 },
        ownership: { kind: "ORGANIZATION" },
      },
    ));
    await expect(repositories.resources.findById(contextA, "resource-shared"))
      .resolves.toMatchObject({
        displayName: "resource-shared",
        additionalScopeNodeIds: [],
      });
    await expectTenantNotFound(repositories.resourcePools.update(
      contextA,
      "pool-shared",
      { displayName: "must roll back", resourceIds: ["resource-b-only"] },
    ));
    await expect(repositories.resourcePools.findById(contextA, "pool-shared"))
      .resolves.toMatchObject({
        displayName: "pool-shared",
        resourceIds: ["resource-shared"],
      });
    await expectTenantNotFound(repositories.serviceOfferings.insert(contextA, {
      ...offeringInput("offering-cross-service", "service-b-only"),
    }));
    await expectTenantNotFound(repositories.serviceOfferings.insert(contextA, {
      ...offeringInput("offering-cross-scope", "service-shared"),
      scopeNodeId: "scope-b-only",
    }));
    await expectTenantNotFound(repositories.policyAssignments.put(contextA, {
      owner: owner("organization-a", "RESOURCE", "resource-b-only"),
      policyKey: "hidden-owner",
      value: { state: "DISABLED" },
    }));
  });

  test("rejects invalid policy discriminants and persisted impossible states", async () => {
    const fixture = await createFixture();
    const { dataSource, repositories, contextA } = fixture;
    const organizationOwner = owner(
      "organization-a",
      "ORGANIZATION",
      "organization-a",
    );
    const invalidValues = [
      { state: "UNKNOWN" },
      { state: "VALUE" },
      { state: "INHERIT", value: 1 },
      { state: "DISABLED", value: 1 },
      { state: "UNLIMITED", value: 1 },
    ];

    for (const [index, value] of invalidValues.entries()) {
      const policyKey = `invalid-${index}`;
      await expect(repositories.policyAssignments.put(contextA, {
        owner: organizationOwner,
        policyKey,
        value: value as never,
      })).rejects.toBeInstanceOf(TypeError);
      await expect(repositories.policyAssignments.find(
        contextA,
        organizationOwner,
        policyKey,
      )).resolves.toBeNull();
    }

    await dataSource.query("PRAGMA ignore_check_constraints = ON");
    await dataSource.getRepository("ReserbasePolicyAssignment").insert({
      organizationId: "organization-a",
      ownerKind: "ORGANIZATION",
      ownerId: "organization-a",
      policyKey: "persisted-invalid",
      state: "UNKNOWN",
      value: null,
    });
    await dataSource.query("PRAGMA ignore_check_constraints = OFF");

    await expect(repositories.policyAssignments.find(
      contextA,
      organizationOwner,
      "persisted-invalid",
    )).rejects.toBeInstanceOf(TypeError);
  });

  test("normalizes a service insert whose context organization is absent", async () => {
    const { repositories } = await createFixture();

    await expectTenantNotFound(repositories.services.insert(
      context("organization-absent"),
      serviceInput("service-orphan"),
    ));
  });

  test("loads each association aggregate with one SELECT statement", async () => {
    const fixture = await createFixture();
    await seedSharedFamilies(fixture);
    const { repositories, contextA, queries } = fixture;
    const reads = [
      () => repositories.memberships.findById(contextA, "membership-shared"),
      () => repositories.resources.findById(contextA, "resource-shared"),
      () => repositories.resourcePools.findById(contextA, "pool-shared"),
    ];

    for (const read of reads) {
      queries.length = 0;
      await expect(read()).resolves.not.toBeNull();
      expect(queries.filter((query) => /^SELECT\b/i.test(query.trim())))
        .toHaveLength(1);
    }
  });

  test("normalizes a record removed between service update and reload", async () => {
    const fixture = await createFixture();
    const { dataSource, repositories, contextA } = fixture;
    await repositories.services.insert(contextA, serviceInput("service-race"));
    const runTransaction = dataSource.transaction.bind(dataSource);
    const transactionSpy = vi.spyOn(dataSource, "transaction");
    transactionSpy.mockImplementation((async (...arguments_: unknown[]) => {
      const operation = arguments_.at(-1) as (
        manager: EntityManager,
      ) => Promise<unknown>;
      return runTransaction(async (manager) => {
        const repository = manager.getRepository("ReserbaseService");
        const update = repository.update.bind(repository);
        vi.spyOn(repository, "update").mockImplementationOnce(async (
          criteria,
          partialEntity,
        ) => {
          const result = await update(criteria, partialEntity);
          await repository.delete({
            organizationId: "organization-a",
            serviceId: "service-race",
          });
          return result;
        });
        return operation(manager);
      });
    }) as DataSource["transaction"]);

    await expectTenantNotFound(repositories.services.update(
      contextA,
      "service-race",
      { displayName: "updated" },
    ));
    expect(transactionSpy).toHaveBeenCalledTimes(1);
    transactionSpy.mockRestore();
    await expect(repositories.services.findById(contextA, "service-race"))
      .resolves.toMatchObject({ displayName: "service-race" });
  });

  test.each(lifecycleUpdateCases)(
    "returns authoritative lifecycle state after a concurrent %s deactivation",
    async (_label, entityName, update, read) => {
      const fixture = await createFixture();
      await seedSharedFamilies(fixture);
      const { dataSource } = fixture;
      const globalRepository = dataSource.getRepository(entityName);
      const globalUpdate = interposeDeactivation(globalRepository);
      const runTransaction = dataSource.transaction.bind(dataSource);
      const transactionSpy = vi.spyOn(dataSource, "transaction");
      transactionSpy.mockImplementation((async (...arguments_: unknown[]) => {
        const operation = arguments_.at(-1) as (
          manager: EntityManager,
        ) => Promise<unknown>;
        return runTransaction(async (manager) => {
          interposeDeactivation(manager.getRepository(entityName));
          return operation(manager);
        });
      }) as DataSource["transaction"]);

      const returned = await update(fixture);
      expect(transactionSpy).toHaveBeenCalledTimes(1);
      transactionSpy.mockRestore();
      globalUpdate.mockRestore();
      const persisted = await read(fixture);

      expect(returned.state).toBe("INACTIVE");
      expect(persisted?.state).toBe("INACTIVE");
    },
  );

  test("keeps policy put and remove inside organization, owner, and key predicates", async () => {
    const fixture = await createFixture();
    await seedSharedFamilies(fixture);
    const { repositories, contextA, contextB } = fixture;
    const ownerA = owner("organization-a", "RESOURCE", "resource-shared");
    const ownerB = owner("organization-b", "RESOURCE", "resource-shared");

    await repositories.policyAssignments.put(contextA, {
      owner: ownerA,
      policyKey: "capacity-policy",
      value: { state: "DISABLED" },
    });
    await repositories.policyAssignments.remove(
      contextA,
      ownerA,
      "capacity-policy",
    );

    await expect(repositories.policyAssignments.find(
      contextA,
      ownerA,
      "capacity-policy",
    )).resolves.toBeNull();
    await expect(repositories.policyAssignments.find(
      contextB,
      ownerB,
      "capacity-policy",
    )).resolves.toMatchObject({ value: { state: "VALUE", value: 1 } });
    await expectTenantNotFound(repositories.policyAssignments.remove(
      contextA,
      ownerA,
      "capacity-policy",
    ));
    await expectTenantNotFound(repositories.policyAssignments.remove(
      contextA,
      owner("organization-a", "RESOURCE", "resource-b-only"),
      "capacity-policy",
    ));
  });

  test("exposes only parent-neutral scope operations", async () => {
    const { repositories } = await createFixture();

    expect(Object.keys(repositories.scopes).sort()).toEqual([
      "findById",
      "updateDetails",
    ]);
    for (const forbidden of [
      "createScope",
      "insert",
      "update",
      "setParent",
      "move",
      "moveScope",
    ]) {
      expect(forbidden in repositories.scopes).toBe(false);
    }

    expect(Object.keys(repositories.scopeHierarchy).sort()).toEqual([
      "createScope",
      "managerCanManageScope",
      "moveScope",
    ] satisfies (keyof ScopeHierarchyRepository)[]);
    for (const [name, repository] of Object.entries(repositories)) {
      if (name === "dataSource" || name === "scopeHierarchy") {
        continue;
      }
      expect("createScope" in repository).toBe(false);
      expect("moveScope" in repository).toBe(false);
    }
  });

  test("applies shared write-input boundaries before SQLite persistence", async () => {
    const { repositories, contextA } = await createFixture();

    await expect(repositories.systemOrganizations.insert({
      organizationId: "x".repeat(65),
      displayName: "invalid",
      state: "ACTIVE",
    })).rejects.toBeInstanceOf(TypeError);
    await expect(repositories.systemOrganizations.insert({
      organizationId: "organization-over-display",
      displayName: "x".repeat(256),
      state: "ACTIVE",
    })).rejects.toBeInstanceOf(TypeError);
    await expect(repositories.services.insert(
      contextA,
      serviceInput(""),
    )).rejects.toBeInstanceOf(TypeError);
    await expect(repositories.services.insert(
      contextA,
      { ...serviceInput("service-over-display"), displayName: "x".repeat(256) },
    )).rejects.toBeInstanceOf(TypeError);
    await expect(repositories.memberships.insert(contextA, {
      membershipId: "membership-over-principal",
      principalId: "x".repeat(65),
      roles: ["CUSTOMER"],
      assignedScopeNodeIds: [],
      permissionIds: [],
      state: "ACTIVE",
    })).rejects.toBeInstanceOf(TypeError);
    await expect(repositories.resources.insert(contextA, {
      ...resourceInput("resource-over-scope"),
      primaryScopeNodeId: "x".repeat(65),
    })).rejects.toBeInstanceOf(TypeError);
    await expect(repositories.policyAssignments.put(contextA, {
      owner: owner("organization-a", "ORGANIZATION", "organization-a"),
      policyKey: "x".repeat(129),
      value: { state: "INHERIT" },
    })).rejects.toBeInstanceOf(TypeError);
    await expect(repositories.services.insert(contextA, {
      serviceId: "😀".repeat(65),
      displayName: "valid",
      state: "ACTIVE",
    })).rejects.toBeInstanceOf(TypeError);
    await expect(repositories.services.insert(contextA, {
      serviceId: "unicode-over-display",
      displayName: "😀".repeat(256),
      state: "ACTIVE",
    })).rejects.toBeInstanceOf(TypeError);
    await expect(repositories.policyAssignments.put(contextA, {
      owner: owner("organization-a", "ORGANIZATION", "organization-a"),
      policyKey: "😀".repeat(129),
      value: { state: "INHERIT" },
    })).rejects.toBeInstanceOf(TypeError);
    await expect(repositories.policyAssignments.put(contextA, {
      owner: owner("organization-a", "RESOURCE", "x".repeat(65)),
      policyKey: "valid-key",
      value: { state: "INHERIT" },
    })).rejects.toBeInstanceOf(TypeError);

    const maximumIdentifier = "i".repeat(64);
    const maximumDisplayName = "d".repeat(255);
    const maximumPolicyKey = "p".repeat(128);
    await expect(repositories.services.insert(contextA, {
      serviceId: maximumIdentifier,
      displayName: maximumDisplayName,
      state: "ACTIVE",
    })).resolves.toMatchObject({
      serviceId: maximumIdentifier,
      displayName: maximumDisplayName,
    });
    await expect(repositories.policyAssignments.put(contextA, {
      owner: owner("organization-a", "ORGANIZATION", "organization-a"),
      policyKey: maximumPolicyKey,
      value: { state: "UNLIMITED" },
    })).resolves.toMatchObject({ policyKey: maximumPolicyKey });

    const unicodeIdentifier = "😀".repeat(64);
    const unicodeDisplayName = "😀".repeat(255);
    const unicodePolicyKey = "😀".repeat(128);
    await expect(repositories.services.insert(contextA, {
      serviceId: unicodeIdentifier,
      displayName: unicodeDisplayName,
      state: "ACTIVE",
    })).resolves.toMatchObject({
      serviceId: unicodeIdentifier,
      displayName: unicodeDisplayName,
    });
    await expect(repositories.policyAssignments.put(contextA, {
      owner: owner("organization-a", "ORGANIZATION", "organization-a"),
      policyKey: unicodePolicyKey,
      value: { state: "DISABLED" },
    })).resolves.toMatchObject({ policyKey: unicodePolicyKey });
  });
});
