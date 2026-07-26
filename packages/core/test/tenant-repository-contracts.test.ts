import { describe, expect, expectTypeOf, test } from "vitest";

import {
  StableError,
  requireDisplayName,
  requireIdentifier,
  requireOrganizationContext,
  requirePolicyKey,
  requireTrustedOrganizationId,
  type AnonymousPrincipal,
  type CurrentOrganizationRepository,
  type CreateScopeInput,
  type OrganizationMembershipRepository,
  type Principal,
  type ReserbaseRequestContext,
  type ScopeHierarchyRepository,
  type ScopeRepository,
  type SystemOrganizationRepository,
  type TrustedOrganizationContext,
} from "../src/index.js";

const principal: Principal = Object.freeze({
  kind: "principal",
  principalId: "principal-one",
});
const anonymous: AnonymousPrincipal = Object.freeze({ kind: "anonymous" });

function requestContext(
  activePrincipal: Principal | AnonymousPrincipal,
  organizationId?: string,
): ReserbaseRequestContext {
  return Object.freeze({
    principal: activePrincipal,
    ...(organizationId === undefined ? {} : { organizationId }),
    locale: "en",
    timeZone: "UTC",
    permissions: Object.freeze([]),
    requestId: "request-one",
  });
}

function compileTimeContractFixtures(
  currentOrganizations: CurrentOrganizationRepository,
  memberships: OrganizationMembershipRepository,
  scopes: ScopeRepository,
  scopeHierarchy: ScopeHierarchyRepository,
  systemOrganizations: SystemOrganizationRepository,
  trusted: TrustedOrganizationContext,
  optional: TrustedOrganizationContext | undefined,
): void {
  void currentOrganizations.findCurrent(trusted);
  void memberships.findById(trusted, "membership-one");
  void scopes.updateDetails(trusted, "scope-one", { displayName: "Scope" });
  const createScopeInput: CreateScopeInput = {
    scopeNodeId: "scope-two",
    kind: "LOCATION",
    displayName: "Scope Two",
    state: "ACTIVE",
    parentScopeNodeId: "scope-one",
  };
  void scopeHierarchy.createScope(trusted, createScopeInput);
  void scopeHierarchy.moveScope(trusted, "scope-two", null);
  void scopeHierarchy.managerCanManageScope(trusted, "scope-two");
  void systemOrganizations.findById("organization-one");

  // @ts-expect-error A raw organization identifier is not a trusted context.
  void memberships.findById("organization-one", "membership-one");
  // @ts-expect-error An optional trusted context cannot authorize a tenant query.
  void memberships.findById(optional, "membership-one");
  // @ts-expect-error The private brand prevents structural construction.
  void memberships.findById({
    organizationId: "organization-one",
    principal,
    requestId: "request-one",
  }, "membership-one");
  // @ts-expect-error Current-organization access accepts no lookup identifier.
  void currentOrganizations.findCurrent(trusted, "organization-two");
  void scopes.updateDetails(trusted, "scope-one", {
    // @ts-expect-error Parent changes are reserved for the hierarchy adapter.
    parentScopeNodeId: "scope-two",
  });
  // @ts-expect-error Scope creation is reserved for the hierarchy adapter.
  void scopes.createScope(trusted, createScopeInput);
}

void compileTimeContractFixtures;

describe("tenant repository core contracts", () => {
  test.each([
    ["authenticated", principal],
    ["anonymous", anonymous],
  ] as const)("derives a frozen %s organization context", (_label, activePrincipal) => {
    const context = requireOrganizationContext(
      requestContext(activePrincipal, "organization-one"),
    );

    expect(context).toMatchObject({
      organizationId: "organization-one",
      principal: activePrincipal,
      requestId: "request-one",
    });
    expect(context.principal.kind).toBe(activePrincipal.kind);
    expect(Object.isFrozen(context)).toBe(true);
    expect(Object.isFrozen(context.principal)).toBe(true);
  });

  test("rejects a missing active organization with a stable error", () => {
    let thrown: unknown;

    try {
      requireOrganizationContext(requestContext(principal));
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(StableError);
    expect(thrown).toMatchObject({ code: "ORGANIZATION_CONTEXT_REQUIRED" });
  });

  test("accepts only the exact trusted context object created by core", () => {
    const trusted = requireOrganizationContext(
      requestContext(principal, "organization-one"),
    );
    const spreadClone = {
      ...trusted,
      organizationId: "organization-two",
    } as TrustedOrganizationContext;
    const descriptorClone = {
      organizationId: "organization-two",
      principal: trusted.principal,
      requestId: trusted.requestId,
    };
    for (const symbol of Object.getOwnPropertySymbols(trusted)) {
      Object.defineProperty(
        descriptorClone,
        symbol,
        Object.getOwnPropertyDescriptor(trusted, symbol)!,
      );
    }
    const proxy = new Proxy(trusted, {});

    expect(requireTrustedOrganizationId(trusted)).toBe("organization-one");
    for (const forged of [spreadClone, descriptorClone, proxy]) {
      expect(() => requireTrustedOrganizationId(
        forged as TrustedOrganizationContext,
      )).toThrow(expect.objectContaining({
        code: "ORGANIZATION_CONTEXT_REQUIRED",
      }));
    }
  });

  test("preserves host principal and request identifiers beyond persistence limits", () => {
    const principalId = "p".repeat(65);
    const requestId = "r".repeat(256);
    const trusted = requireOrganizationContext(Object.freeze({
      principal: Object.freeze({ kind: "principal" as const, principalId }),
      organizationId: "organization-one",
      locale: "en",
      timeZone: "UTC",
      permissions: Object.freeze([]),
      requestId,
    }));

    expect(trusted.principal).toEqual({ kind: "principal", principalId });
    expect(trusted.requestId).toBe(requestId);

    const maximumOrganizationId = "😀".repeat(64);
    expect(requireOrganizationContext(Object.freeze({
      ...requestContext(principal, maximumOrganizationId),
    })).organizationId).toBe(maximumOrganizationId);
    expect(() => requireOrganizationContext(Object.freeze({
      ...requestContext(principal, "😀".repeat(65)),
    }))).toThrow(TypeError);
  });

  test("defines separate system, current-organization, tenant, and scope ports", () => {
    expectTypeOf<keyof SystemOrganizationRepository>().toEqualTypeOf<
      "findById" | "insert" | "update" | "deactivate"
    >();
    expectTypeOf<keyof CurrentOrganizationRepository>().toEqualTypeOf<
      "findCurrent" | "updateCurrent"
    >();
    expectTypeOf<keyof OrganizationMembershipRepository>().toEqualTypeOf<
      "findById" | "insert" | "update" | "deactivate"
    >();
    expectTypeOf<keyof ScopeRepository>().toEqualTypeOf<
      "findById" | "updateDetails"
    >();
    expectTypeOf<keyof ScopeHierarchyRepository>().toEqualTypeOf<
      "createScope" | "moveScope" | "managerCanManageScope"
    >();
    expectTypeOf<Extract<keyof CreateScopeInput, "organizationId">>()
      .toEqualTypeOf<never>();
    expectTypeOf<Extract<keyof ScopeRepository,
      "createScope" | "insert" | "update" | "setParent" | "move" | "moveScope"
    >>().toEqualTypeOf<never>();
  });

  test.each([
    [requireIdentifier, 64, "identifier"],
    [requireDisplayName, 255, "display name"],
    [requirePolicyKey, 128, "policy key"],
  ] as const)("validates the shared $2 boundary", (validator, limit, _label) => {
    const boundary = "x".repeat(limit);

    expect(validator(boundary)).toBe(boundary);
    for (const invalid of ["", "x".repeat(limit + 1)]) {
      expect(() => validator(invalid)).toThrow(TypeError);
    }
  });

  test.each([
    [requireIdentifier, 64],
    [requireDisplayName, 255],
    [requirePolicyKey, 128],
  ] as const)("counts Unicode code points for bounded text", (validator, limit) => {
    expect(validator("😀".repeat(limit))).toBe("😀".repeat(limit));
    expect(() => validator("😀".repeat(limit + 1))).toThrow(TypeError);
  });
});
