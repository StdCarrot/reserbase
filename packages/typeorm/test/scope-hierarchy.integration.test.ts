import {
  requireOrganizationContext,
  type ReserbaseRequestContext,
  type ScopeHierarchyRepository,
  type TrustedOrganizationContext,
} from "@reserbase/core";
import { DataSource } from "typeorm";
import { afterEach, describe, expect, test } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmTenancyRepositories,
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

function context(
  organizationId: string,
  principalId: string,
  permissionIds: readonly string[] = [],
): TrustedOrganizationContext {
  const requestContext: ReserbaseRequestContext = Object.freeze({
    principal: Object.freeze({ kind: "principal", principalId }),
    organizationId,
    locale: "en",
    timeZone: "UTC",
    permissions: Object.freeze(permissionIds.map((permissionId) => Object.freeze({ permissionId }))),
    requestId: `request-${organizationId}-${principalId}`,
  });
  return requireOrganizationContext(requestContext);
}

function compileTimeHierarchyBoundary(
  hierarchy: ScopeHierarchyRepository,
  trusted: TrustedOrganizationContext,
): void {
  void hierarchy.createScope(trusted, {
    scopeNodeId: "scope-one",
    displayName: "Scope One",
    kind: "LOCATION",
    parentScopeNodeId: null,
    state: "ACTIVE",
  });
  void hierarchy.moveScope(trusted, "scope-one", null);
  void hierarchy.managerCanManageScope(trusted, "scope-one");

  void hierarchy.createScope(trusted, {
    // @ts-expect-error Organization identity comes only from trusted context.
    organizationId: "organization-other",
    scopeNodeId: "scope-two",
    displayName: "Scope Two",
    kind: "LOCATION",
    parentScopeNodeId: null,
    state: "ACTIVE",
  });
  // @ts-expect-error Manager identity comes only from trusted context.
  void hierarchy.managerCanManageScope(trusted, "scope-one", "principal-other");
}

void compileTimeHierarchyBoundary;

async function createFixture() {
  const namespace = createDatabaseNamespace({
    dialect: "sqlite",
    tablePrefix: "scope_hierarchy_",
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

  const principalIds = [
    "org-admin-a",
    "manager-a",
    "employee-a",
    "customer-a",
    "manager-b",
  ];
  await dataSource.getRepository("ReserbasePrincipal").insert(
    principalIds.map((principalId) => ({ principalId, kind: "principal" })),
  );

  return {
    dataSource,
    repositories,
    hierarchy: repositories.scopeHierarchy,
    adminA: context("organization-a", "org-admin-a"),
    managerA: context("organization-a", "manager-a"),
    employeeA: context("organization-a", "employee-a"),
    customerA: context("organization-a", "customer-a"),
    managerB: context("organization-b", "manager-b"),
  };
}

async function createTree(
  fixture: Awaited<ReturnType<typeof createFixture>>,
) {
  const { hierarchy, adminA, managerB } = fixture;
  await hierarchy.createScope(adminA, {
    scopeNodeId: "root",
    displayName: "Root",
    kind: "REGION",
    parentScopeNodeId: null,
    state: "ACTIVE",
  });
  await hierarchy.createScope(adminA, {
    scopeNodeId: "region",
    displayName: "Region",
    kind: "REGION",
    parentScopeNodeId: "root",
    state: "ACTIVE",
  });
  await hierarchy.createScope(adminA, {
    scopeNodeId: "location",
    displayName: "Location",
    kind: "LOCATION",
    parentScopeNodeId: "region",
    state: "ACTIVE",
  });
  await hierarchy.createScope(adminA, {
    scopeNodeId: "sibling",
    displayName: "Sibling",
    kind: "REGION",
    parentScopeNodeId: "root",
    state: "ACTIVE",
  });
  await hierarchy.createScope(managerB, {
    scopeNodeId: "root-b",
    displayName: "Root B",
    kind: "REGION",
    parentScopeNodeId: null,
    state: "ACTIVE",
  });
}

async function ancestryRows(dataSource: DataSource, organizationId: string) {
  const rows = await dataSource.getRepository("ReserbaseScopeAncestry")
    .findBy({ organizationId });
  return rows.map((row) => ({
    ancestorScopeNodeId: row.ancestorScopeNodeId as string,
    descendantScopeNodeId: row.descendantScopeNodeId as string,
    depth: row.depth as number,
  })).sort((left, right) => (
    left.ancestorScopeNodeId.localeCompare(right.ancestorScopeNodeId)
    || left.descendantScopeNodeId.localeCompare(right.descendantScopeNodeId)
    || left.depth - right.depth
  ));
}

describe("TypeORM scope hierarchy repository", () => {
  test("serializes concurrent identical creates across repository instances", async () => {
    const fixture = await createFixture();
    const secondRepositories = createTypeOrmTenancyRepositories(
      fixture.dataSource,
    );
    const input = {
      scopeNodeId: "concurrent-root",
      displayName: "Concurrent Root",
      kind: "REGION" as const,
      parentScopeNodeId: null,
      state: "ACTIVE" as const,
    };

    const outcomes = await Promise.allSettled([
      fixture.hierarchy.createScope(fixture.adminA, input),
      secondRepositories.scopeHierarchy.createScope(fixture.adminA, input),
    ]);

    expect(outcomes.filter((outcome) => outcome.status === "fulfilled"))
      .toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.status === "rejected"))
      .toHaveLength(1);
    await expect(fixture.repositories.scopes.findById(
      fixture.adminA,
      "concurrent-root",
    )).resolves.toMatchObject({ parentScopeNodeId: null });
    expect(await ancestryRows(fixture.dataSource, "organization-a")).toEqual([
      {
        ancestorScopeNodeId: "concurrent-root",
        descendantScopeNodeId: "concurrent-root",
        depth: 0,
      },
    ]);
  });

  test("serializes concurrent identical moves across repository instances", async () => {
    const fixture = await createFixture();
    await createTree(fixture);
    const secondRepositories = createTypeOrmTenancyRepositories(
      fixture.dataSource,
    );

    const outcomes = await Promise.allSettled([
      fixture.hierarchy.moveScope(fixture.adminA, "region", "sibling"),
      secondRepositories.scopeHierarchy.moveScope(
        fixture.adminA,
        "region",
        "sibling",
      ),
    ]);

    expect(outcomes).toEqual([
      expect.objectContaining({ status: "fulfilled" }),
      expect.objectContaining({ status: "fulfilled" }),
    ]);
    await expect(fixture.repositories.scopes.findById(
      fixture.adminA,
      "region",
    )).resolves.toMatchObject({ parentScopeNodeId: "sibling" });
    expect(await ancestryRows(fixture.dataSource, "organization-a")).toEqual([
      { ancestorScopeNodeId: "location", descendantScopeNodeId: "location", depth: 0 },
      { ancestorScopeNodeId: "region", descendantScopeNodeId: "location", depth: 1 },
      { ancestorScopeNodeId: "region", descendantScopeNodeId: "region", depth: 0 },
      { ancestorScopeNodeId: "root", descendantScopeNodeId: "location", depth: 3 },
      { ancestorScopeNodeId: "root", descendantScopeNodeId: "region", depth: 2 },
      { ancestorScopeNodeId: "root", descendantScopeNodeId: "root", depth: 0 },
      { ancestorScopeNodeId: "root", descendantScopeNodeId: "sibling", depth: 1 },
      { ancestorScopeNodeId: "sibling", descendantScopeNodeId: "location", depth: 2 },
      { ancestorScopeNodeId: "sibling", descendantScopeNodeId: "region", depth: 1 },
      { ancestorScopeNodeId: "sibling", descendantScopeNodeId: "sibling", depth: 0 },
    ]);
  });

  test("creates a scope and all authoritative ancestry in one transaction", async () => {
    const fixture = await createFixture();
    await createTree(fixture);

    await expect(fixture.hierarchy.createScope(fixture.adminA, {
      scopeNodeId: "orphan",
      displayName: "Orphan",
      kind: "LOCATION",
      parentScopeNodeId: "root-b",
      state: "ACTIVE",
    })).rejects.toMatchObject({ code: "SCOPE_PARENT_NOT_FOUND" });

    await expect(fixture.repositories.scopes.findById(
      fixture.adminA,
      "orphan",
    )).resolves.toBeNull();
    expect(await ancestryRows(fixture.dataSource, "organization-a")).toEqual([
      { ancestorScopeNodeId: "location", descendantScopeNodeId: "location", depth: 0 },
      { ancestorScopeNodeId: "region", descendantScopeNodeId: "location", depth: 1 },
      { ancestorScopeNodeId: "region", descendantScopeNodeId: "region", depth: 0 },
      { ancestorScopeNodeId: "root", descendantScopeNodeId: "location", depth: 2 },
      { ancestorScopeNodeId: "root", descendantScopeNodeId: "region", depth: 1 },
      { ancestorScopeNodeId: "root", descendantScopeNodeId: "root", depth: 0 },
      { ancestorScopeNodeId: "root", descendantScopeNodeId: "sibling", depth: 1 },
      { ancestorScopeNodeId: "sibling", descendantScopeNodeId: "sibling", depth: 0 },
    ]);
  });

  test("moves a subtree and rewrites external ancestry atomically", async () => {
    const fixture = await createFixture();
    await createTree(fixture);

    await expect(fixture.hierarchy.moveScope(
      fixture.adminA,
      "region",
      "sibling",
    )).resolves.toMatchObject({
      scopeNodeId: "region",
      parentScopeNodeId: "sibling",
      organizationId: "organization-a",
    });
    await expect(fixture.repositories.scopes.findById(
      fixture.adminA,
      "location",
    )).resolves.toMatchObject({
      parentScopeNodeId: "region",
      organizationId: "organization-a",
    });
    expect(await ancestryRows(fixture.dataSource, "organization-a")).toEqual([
      { ancestorScopeNodeId: "location", descendantScopeNodeId: "location", depth: 0 },
      { ancestorScopeNodeId: "region", descendantScopeNodeId: "location", depth: 1 },
      { ancestorScopeNodeId: "region", descendantScopeNodeId: "region", depth: 0 },
      { ancestorScopeNodeId: "root", descendantScopeNodeId: "location", depth: 3 },
      { ancestorScopeNodeId: "root", descendantScopeNodeId: "region", depth: 2 },
      { ancestorScopeNodeId: "root", descendantScopeNodeId: "root", depth: 0 },
      { ancestorScopeNodeId: "root", descendantScopeNodeId: "sibling", depth: 1 },
      { ancestorScopeNodeId: "sibling", descendantScopeNodeId: "location", depth: 2 },
      { ancestorScopeNodeId: "sibling", descendantScopeNodeId: "region", depth: 1 },
      { ancestorScopeNodeId: "sibling", descendantScopeNodeId: "sibling", depth: 0 },
    ]);
  });

  test("rejects cycles and cross-organization parents without changing closure rows", async () => {
    const fixture = await createFixture();
    await createTree(fixture);
    const before = await ancestryRows(fixture.dataSource, "organization-a");

    await expect(fixture.hierarchy.moveScope(
      fixture.adminA,
      "region",
      "location",
    )).rejects.toMatchObject({ code: "SCOPE_CYCLE" });
    expect(await ancestryRows(fixture.dataSource, "organization-a")).toEqual(before);
    await expect(fixture.hierarchy.moveScope(
      fixture.adminA,
      "region",
      "root-b",
    )).rejects.toMatchObject({ code: "SCOPE_PARENT_NOT_FOUND" });
    await expect(fixture.hierarchy.moveScope(
      fixture.adminA,
      "region",
      "absent",
    )).rejects.toMatchObject({ code: "SCOPE_PARENT_NOT_FOUND" });
    expect(await ancestryRows(fixture.dataSource, "organization-a")).toEqual(before);
  });

  test("derives manager subtrees from the trusted organization and principal", async () => {
    const fixture = await createFixture();
    await createTree(fixture);
    const { repositories } = fixture;

    await repositories.memberships.insert(fixture.adminA, {
      membershipId: "membership-admin",
      principalId: "org-admin-a",
      roles: ["ORG_ADMIN"],
      assignedScopeNodeIds: [],
      permissionIds: [],
      state: "ACTIVE",
    });
    await repositories.memberships.insert(fixture.managerA, {
      membershipId: "membership-manager",
      principalId: "manager-a",
      roles: ["MANAGER"],
      assignedScopeNodeIds: ["region"],
      permissionIds: [],
      state: "ACTIVE",
    });
    await repositories.memberships.insert(fixture.employeeA, {
      membershipId: "membership-employee",
      principalId: "employee-a",
      roles: ["EMPLOYEE"],
      assignedScopeNodeIds: ["region"],
      permissionIds: [],
      state: "ACTIVE",
    });
    await repositories.memberships.insert(fixture.customerA, {
      membershipId: "membership-customer",
      principalId: "customer-a",
      roles: ["CUSTOMER"],
      assignedScopeNodeIds: [],
      permissionIds: [],
      state: "ACTIVE",
    });
    await repositories.memberships.insert(fixture.managerB, {
      membershipId: "membership-manager-b",
      principalId: "manager-b",
      roles: ["MANAGER"],
      assignedScopeNodeIds: ["root-b"],
      permissionIds: [],
      state: "ACTIVE",
    });

    await expect(fixture.hierarchy.managerCanManageScope(
      fixture.adminA,
      "location",
    )).resolves.toBe(true);
    await expect(fixture.hierarchy.managerCanManageScope(
      fixture.managerA,
      "location",
    )).resolves.toBe(true);
    await expect(fixture.hierarchy.managerCanManageScope(
      fixture.managerA,
      "sibling",
    )).resolves.toBe(false);
    await expect(fixture.hierarchy.managerCanManageScope(
      fixture.managerA,
      "root-b",
    )).resolves.toBe(false);
    await expect(fixture.hierarchy.managerCanManageScope(
      fixture.employeeA,
      "location",
    )).resolves.toBe(false);
    await expect(fixture.hierarchy.managerCanManageScope(
      fixture.customerA,
      "location",
    )).resolves.toBe(false);
    await expect(fixture.hierarchy.managerCanManageScope(
      fixture.managerB,
      "root-b",
    )).resolves.toBe(true);
  });

  test("applies scoped membership and hierarchy writes using current manager authority", async () => {
    const fixture = await createFixture();
    await createTree(fixture);
    const { hierarchy, repositories, managerA, adminA } = fixture;
    const permissionIds = ["reserbase.membership.manage", "reserbase.scope.manage"];
    const authorizedManager = context("organization-a", "manager-a", permissionIds);
    await repositories.memberships.insert(adminA, {
      membershipId: "manage-region",
      principalId: "manager-a",
      roles: ["MANAGER"],
      assignedScopeNodeIds: ["region"],
      permissionIds,
      state: "ACTIVE",
    });
    await repositories.memberships.insert(adminA, {
      membershipId: "region-customer",
      principalId: "customer-a",
      roles: ["CUSTOMER"],
      assignedScopeNodeIds: ["location"],
      permissionIds: [],
      state: "ACTIVE",
    });
    const validGrant = { roles: ["MANAGER"] as const, assignedScopeNodeIds: ["location"], permissionIds: ["reserbase.scope.manage"] };
    await expect(repositories.memberships.update(managerA, "region-customer", validGrant, true))
      .rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
    await expect(repositories.memberships.update(authorizedManager, "region-customer", validGrant, true))
      .resolves.toMatchObject(validGrant);
    await expect(repositories.memberships.update(authorizedManager, "region-customer", {
      ...validGrant, roles: ["EMPLOYEE"],
    }, true)).rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
    await expect(repositories.memberships.update(authorizedManager, "region-customer", {
      ...validGrant, assignedScopeNodeIds: ["sibling"],
    }, true)).rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });

    const child = {
      scopeNodeId: "managed-destination", displayName: "Managed destination",
      kind: "REGION" as const, parentScopeNodeId: "region", state: "ACTIVE" as const,
    };
    await expect(hierarchy.createScope(managerA, child, true))
      .rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
    await expect(hierarchy.createScope(authorizedManager, child, true)).resolves.toMatchObject(child);
    await expect(hierarchy.moveScope(managerA, "location", "managed-destination", true))
      .rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
    await expect(hierarchy.moveScope(authorizedManager, "location", "managed-destination", true))
      .resolves.toMatchObject({ parentScopeNodeId: "managed-destination" });
    await expect(hierarchy.moveScope(authorizedManager, "location", "sibling", true))
      .rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
    await expect(hierarchy.moveScope(authorizedManager, "location", null, true))
      .rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });

    await repositories.memberships.update(adminA, "manage-region", {
      roles: ["MANAGER"], assignedScopeNodeIds: ["region"], permissionIds: ["reserbase.membership.manage"],
    });
    await expect(hierarchy.moveScope(authorizedManager, "location", "region", true))
      .rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
  });
});
