import { describe, expect, expectTypeOf, test } from "vitest";

import {
  createOrganizationOperationScope,
  createSystemOperationScope,
  requireCreatedOperationScope,
  requireOrganizationContext,
  type OperationScope,
  type OrganizationOperationScope,
  type SystemOperationScope,
} from "../src/index.js";

function requestContext(
  organizationId: string | undefined = "organization-a",
) {
  return Object.freeze({
    principal: Object.freeze({
      kind: "principal" as const,
      principalId: "principal-a",
    }),
    ...(organizationId === undefined ? {} : { organizationId }),
    locale: "en",
    timeZone: "UTC",
    permissions: Object.freeze([]),
    requestId: "request-a",
  });
}

describe("operation scope", () => {
  test("defines an explicit system-or-organization union", () => {
    expectTypeOf<OperationScope>().toEqualTypeOf<
      SystemOperationScope | OrganizationOperationScope
    >();
    expectTypeOf<SystemOperationScope["kind"]>().toEqualTypeOf<"SYSTEM">();
    expectTypeOf<OrganizationOperationScope["kind"]>()
      .toEqualTypeOf<"ORGANIZATION">();
    expectTypeOf<Extract<keyof SystemOperationScope, "organizationId">>()
      .toEqualTypeOf<never>();
  });

  test("creates an immutable system scope without a target organization", () => {
    const supplied = {
      principal: { kind: "principal" as const, principalId: "system-admin" },
      requestId: "request-system",
    };
    const scope = createSystemOperationScope(supplied);
    supplied.principal.principalId = "changed";
    supplied.requestId = "changed";

    expect(scope).toEqual({
      kind: "SYSTEM",
      principal: { kind: "principal", principalId: "system-admin" },
      requestId: "request-system",
    });
    expect(scope).not.toHaveProperty("organizationId");
    expect(Object.isFrozen(scope)).toBe(true);
    expect(Object.isFrozen(scope.principal)).toBe(true);
    expect(requireCreatedOperationScope(scope)).toBe(scope);
  });

  test("creates an organization scope only from a trusted organization context", () => {
    const trusted = requireOrganizationContext(requestContext());
    const scope = createOrganizationOperationScope(trusted);

    expect(scope).toEqual({
      kind: "ORGANIZATION",
      organizationId: "organization-a",
      principal: { kind: "principal", principalId: "principal-a" },
      requestId: "request-a",
    });
    expect(Object.isFrozen(scope)).toBe(true);
    expect(requireCreatedOperationScope(scope)).toBe(scope);
    expect(() => createOrganizationOperationScope({
      organizationId: "organization-a",
      principal: { kind: "principal", principalId: "principal-a" },
      requestId: "request-a",
    } as never)).toThrow("An active organization context is required.");
  });

  test("preserves an explicit anonymous principal in an organization scope", () => {
    const trusted = requireOrganizationContext(Object.freeze({
      ...requestContext(),
      principal: Object.freeze({ kind: "anonymous" as const }),
    }));

    expect(createOrganizationOperationScope(trusted).principal)
      .toEqual({ kind: "anonymous" });
  });

  test.each([
    { principal: { kind: "anonymous" }, requestId: "request-system" },
    {
      principal: { kind: "principal", principalId: "system-admin" },
      requestId: "",
    },
    {
      principal: { kind: "principal", principalId: "system-admin" },
      requestId: "request-system",
      organizationId: "organization-a",
    },
  ])("rejects an invalid system scope input %#", (input) => {
    expect(() => createSystemOperationScope(input as never)).toThrow(TypeError);
  });

  test("rejects copied, forged, proxied, and accessor-bearing scopes", () => {
    const system = createSystemOperationScope({
      principal: { kind: "principal", principalId: "system-admin" },
      requestId: "request-system",
    });
    const organization = createOrganizationOperationScope(
      requireOrganizationContext(requestContext()),
    );

    expect(() => requireCreatedOperationScope({ ...system } as never))
      .toThrow("Operation scope must be created by its operation scope factory.");
    expect(() => requireCreatedOperationScope({ ...organization } as never))
      .toThrow("Operation scope must be created by its operation scope factory.");
    expect(() => requireCreatedOperationScope(new Proxy(system, {}) as never))
      .toThrow("Operation scope must be created by its operation scope factory.");
    expect(() => createSystemOperationScope(Object.defineProperty({}, "principal", {
      enumerable: true,
      get: () => ({ kind: "principal", principalId: "system-admin" }),
    }) as never)).toThrow(TypeError);
  });
});
