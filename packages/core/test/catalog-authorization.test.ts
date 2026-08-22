import { describe, expect, expectTypeOf, test } from "vitest";

import * as core from "../src/index.js";

type CatalogOwnership =
  | { readonly kind: "ORGANIZATION" }
  | { readonly kind: "PRINCIPAL"; readonly principalId: string };

type OfferingVisibility = "PUBLIC" | "ORGANIZATION" | "INVITE_ONLY";

function resourceInput(ownership: CatalogOwnership) {
  return {
    resourceId: "resource-one",
    organizationId: "organization-one",
    primaryScopeNodeId: "scope-one",
    displayName: "Resource One",
    capacity: { state: "VALUE" as const, value: 1 },
    ownership,
    state: "ACTIVE" as const,
  };
}

function offeringInput(
  ownership: CatalogOwnership,
  visibility: OfferingVisibility,
  priceDefinition: unknown,
) {
  return {
    serviceOfferingId: "offering-one",
    organizationId: "organization-one",
    serviceId: "service-one",
    scopeNodeId: "scope-one",
    displayName: "Offering One",
    inventoryMode: "ON_DEMAND" as const,
    ownership,
    visibility,
    priceDefinition,
    state: "ACTIVE" as const,
  };
}

function membershipInput(permissionIds: readonly string[]) {
  return {
    membershipId: "membership-one",
    organizationId: "organization-one",
    principalId: "principal-one",
    roles: ["CUSTOMER" as const],
    assignedScopeNodeIds: [],
    permissionIds,
    state: "ACTIVE" as const,
  };
}

describe("catalog authorization contracts", () => {
  test("exposes explicit organization and principal catalog ownership", () => {
    const organizationOwned = core.createResource(
      resourceInput({ kind: "ORGANIZATION" }) as never,
    ) as core.Resource & { readonly ownership: CatalogOwnership };
    const principalOwned = core.createResource(
      resourceInput({ kind: "PRINCIPAL", principalId: "principal-one" }) as never,
    ) as core.Resource & { readonly ownership: CatalogOwnership };

    expect(organizationOwned.ownership).toEqual({ kind: "ORGANIZATION" });
    expect(principalOwned.ownership).toEqual({
      kind: "PRINCIPAL",
      principalId: "principal-one",
    });
    expect(Object.isFrozen(organizationOwned.ownership)).toBe(true);
    expect(Object.isFrozen(principalOwned.ownership)).toBe(true);
    expect(() => core.createResource(resourceInput(null as never) as never))
      .toThrow(TypeError);
    expect(() => core.createResource(resourceInput({
      kind: "PRINCIPAL",
      principalId: "p".repeat(65),
    }) as never)).toThrow(TypeError);
  });

  test("requires explicit visibility and an immutable bounded price definition", () => {
    const callerPrice = {
      amount: 25_000,
      currency: "KRW",
      tiers: [{ minimumPartySize: 2, amount: 45_000 }],
    };
    const offering = core.createServiceOffering(
      offeringInput(
        { kind: "PRINCIPAL", principalId: "principal-one" },
        "INVITE_ONLY",
        callerPrice,
      ) as never,
    ) as core.ServiceOffering & {
      readonly ownership: CatalogOwnership;
      readonly visibility: OfferingVisibility;
      readonly priceDefinition: Readonly<Record<string, unknown>>;
    };

    callerPrice.amount = 1;
    callerPrice.tiers[0]!.amount = 1;

    expect(offering.ownership).toEqual({
      kind: "PRINCIPAL",
      principalId: "principal-one",
    });
    expect(offering.visibility).toBe("INVITE_ONLY");
    expect(offering.priceDefinition).toEqual({
      amount: 25_000,
      currency: "KRW",
      tiers: [{ minimumPartySize: 2, amount: 45_000 }],
    });
    expect(Object.isFrozen(offering.priceDefinition)).toBe(true);
    expect(Object.isFrozen(offering.priceDefinition.tiers)).toBe(true);
    expect(Object.isFrozen(
      (offering.priceDefinition.tiers as readonly object[])[0],
    )).toBe(true);

    const explicitNull = core.createServiceOffering(
      offeringInput({ kind: "ORGANIZATION" }, "ORGANIZATION", null) as never,
    ) as core.ServiceOffering & { readonly priceDefinition: unknown };
    expect(explicitNull.priceDefinition).toBeNull();

    expect(() => core.createServiceOffering(offeringInput(
      { kind: "ORGANIZATION" },
      "PUBLIC",
      { paymentToken: "secret" },
    ) as never)).toThrow(/sensitive key/i);
    expect(() => core.createServiceOffering(offeringInput(
      { kind: "ORGANIZATION" },
      "PUBLIC",
      { nested: Array.from({ length: 65 }, (_, index) => index) },
    ) as never)).toThrow(TypeError);
  });

  test("uses one normalized syntactic permission identifier factory", () => {
    const createPermissionId = (
      core as unknown as { createPermissionId?: (input: string) => string }
    ).createPermissionId;

    expectTypeOf(createPermissionId).toEqualTypeOf<
      ((input: string) => string) | undefined
    >();
    expect(createPermissionId).toBeTypeOf("function");
    expect(createPermissionId!("reserbase.catalog.publish"))
      .toBe("reserbase.catalog.publish");
    expect(createPermissionId!("reserbase.extension.vehicle-service.manage"))
      .toBe("reserbase.extension.vehicle-service.manage");

    for (const invalid of [
      "reserbase.Catalog.publish",
      "reserbase.catalog.publish ",
      "reserbase.-catalog.publish",
      "reserbase.catalog-.publish",
      "reserbase.catalog..publish",
      `reserbase.${"a".repeat(65)}.read`,
      "reserbase.extension.vehicle-service",
    ]) {
      expect(() => createPermissionId!(invalid)).toThrow(TypeError);
    }
  });

  test("snapshots unique bounded membership permission identifiers", () => {
    const callerPermissionIds = [
      "reserbase.catalog.read",
      "reserbase.catalog.publish",
    ];
    const membership = core.createOrganizationMembership(
      membershipInput(callerPermissionIds) as never,
    ) as core.OrganizationMembership & { readonly permissionIds: readonly string[] };
    callerPermissionIds.push("reserbase.catalog.manage");

    expect(membership.permissionIds).toEqual([
      "reserbase.catalog.read",
      "reserbase.catalog.publish",
    ]);
    expect(Object.isFrozen(membership.permissionIds)).toBe(true);
    expect(() => core.createOrganizationMembership(membershipInput([
      "reserbase.catalog.publish",
      "reserbase.catalog.publish",
    ]) as never)).toThrow(/duplicates/i);
    expect(() => core.createOrganizationMembership(membershipInput(
      Array.from({ length: 257 }, (_, index) => (
        `reserbase.extension.fixture.permission-${index}`
      )),
    ) as never)).toThrow(TypeError);
  });

  test("keeps role, ownership, publication, and visibility separate", () => {
    const resource = core.createResource(resourceInput({
      kind: "PRINCIPAL",
      principalId: "principal-one",
    }) as never) as core.Resource & { readonly ownership: CatalogOwnership };
    const offering = core.createServiceOffering(offeringInput(
      { kind: "PRINCIPAL", principalId: "principal-one" },
      "PUBLIC",
      null,
    ) as never) as core.ServiceOffering & {
      readonly ownership: CatalogOwnership;
      readonly visibility: OfferingVisibility;
    };
    const granted = core.createOrganizationMembership(membershipInput([
      "reserbase.catalog.publish",
    ]) as never) as core.OrganizationMembership & {
      readonly permissionIds: readonly string[];
    };
    const revoked = core.createOrganizationMembership(membershipInput([]) as never) as
      core.OrganizationMembership & { readonly permissionIds: readonly string[] };
    expect(granted.roles).toEqual(["CUSTOMER"]);
    expect(granted.permissionIds).toContain("reserbase.catalog.publish");
    expect(revoked.roles).toEqual(["CUSTOMER"]);
    expect(revoked.permissionIds).not.toContain("reserbase.catalog.publish");
    expect(resource.ownership).toEqual({
      kind: "PRINCIPAL",
      principalId: "principal-one",
    });
    expect(resource.state).toBe("ACTIVE");
    expect(offering.ownership).toEqual(resource.ownership);
    expect(offering.visibility).toBe("PUBLIC");
    expect(offering.state).toBe("ACTIVE");
  });
});
