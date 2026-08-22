import { describe, expect, expectTypeOf, test } from "vitest";

import {
  createInheritedValue,
  createOrganization,
  createOrganizationMembership,
  createPolicyOwnerReference,
  createPrincipalSystemRoleAssignment,
  createResource,
  createResourceCapacity,
  createResourcePool,
  createResourcePoolMembership,
  createResourceScopeAssignment,
  createScopeNode,
  createService,
  createServiceOffering,
  type DeepReadonlyJson,
  type InheritedValue,
  type InventoryMode,
  type IsJsonCompatible,
  type JsonCompatibleValue,
  type OrganizationRole,
  type PolicyOwnerKind,
  type Principal,
  type PrincipalSystemRoleAssignment,
  type ResourceCapacity,
  type ScopeNodeKind,
  type ServiceOffering,
} from "../src/index.js";

type ForbiddenOfferingField = Extract<
  keyof ServiceOffering,
  | "schedule"
  | "schedules"
  | "occurrence"
  | "occurrences"
  | "resourceRequirement"
  | "resourceRequirements"
  | "price"
  | "booking"
  | "bookings"
  | "allocation"
  | "allocations"
  | "payment"
  | "payments"
  | "waitlist"
  | "waitlists"
>;

type PublicConstructor = (input: never) => unknown;
const createInheritedValueUnchecked = createInheritedValue as unknown as (
  input: unknown,
) => unknown;

interface ProxyVariant<T extends object> {
  readonly name: string;
  readonly value: T;
  readonly trapCount: () => number;
}

interface NamedPolicy {
  enabled: boolean;
  labels: string[];
  nested: {
    limit: number | null;
  };
}

type NamedPolicyAlias = {
  mode: string;
  thresholds: Array<{ value: number }>;
};

function createProxyVariants<T extends object>(target: T): readonly ProxyVariant<T>[] {
  function createHandler(mode: "benign" | "throwing", countTrap: () => void): ProxyHandler<T> {
    function trap<TResult>(operation: () => TResult): TResult {
      countTrap();
      if (mode === "throwing") {
        throw new Error("Proxy trap must not run.");
      }
      return operation();
    }

    return {
      get(value, key, receiver) {
        return trap(() => Reflect.get(value, key, receiver));
      },
      getOwnPropertyDescriptor(value, key) {
        return trap(() => Reflect.getOwnPropertyDescriptor(value, key));
      },
      getPrototypeOf(value) {
        return trap(() => Reflect.getPrototypeOf(value));
      },
      ownKeys(value) {
        return trap(() => Reflect.ownKeys(value));
      },
    };
  }

  const variants: ProxyVariant<T>[] = [];
  for (const mode of ["benign", "throwing"] as const) {
    let traps = 0;
    variants.push({
      name: mode,
      value: new Proxy(target, createHandler(mode, () => { traps += 1; })),
      trapCount: () => traps,
    });
  }
  let revokedTraps = 0;
  const revoked = Proxy.revocable(
    target,
    createHandler("benign", () => { revokedTraps += 1; }),
  );
  revoked.revoke();
  variants.push({
    name: "revoked",
    value: revoked.proxy,
    trapCount: () => revokedTraps,
  });
  return variants;
}

describe("tenancy and catalog public contracts", () => {
  test("exposes the exact Stage 1 discriminants without changing Principal", () => {
    expectTypeOf<ScopeNodeKind>().toEqualTypeOf<
      "REGION" | "LOCATION" | "VIRTUAL"
    >();
    expectTypeOf<OrganizationRole>().toEqualTypeOf<
      "ORG_ADMIN" | "MANAGER" | "EMPLOYEE" | "CUSTOMER"
    >();
    expectTypeOf<InventoryMode>().toEqualTypeOf<
      "ON_DEMAND" | "FIXED_OCCURRENCE"
    >();
    expectTypeOf<PolicyOwnerKind>().toEqualTypeOf<
      "ORGANIZATION" | "SCOPE" | "RESOURCE" | "OFFERING"
    >();
    expectTypeOf<InheritedValue<string>>().toEqualTypeOf<
      | { readonly state: "INHERIT" }
      | { readonly state: "VALUE"; readonly value: string }
      | { readonly state: "DISABLED" }
      | { readonly state: "UNLIMITED" }
    >();
    expectTypeOf<ResourceCapacity>().toEqualTypeOf<
      | { readonly state: "VALUE"; readonly value: number }
      | { readonly state: "UNLIMITED" }
    >();
    expectTypeOf<Principal>().toEqualTypeOf<{
      readonly kind: "principal";
      readonly principalId: string;
    }>();
    expectTypeOf<PrincipalSystemRoleAssignment>().toEqualTypeOf<{
      readonly principalId: string;
      readonly role: "SYSTEM_ADMIN";
    }>();
    expectTypeOf<ForbiddenOfferingField>().toEqualTypeOf<never>();
  });

  test("constructs frozen organization, global role, scope, and membership records", () => {
    const roles: OrganizationRole[] = ["MANAGER", "EMPLOYEE"];
    const assignedScopeNodeIds = ["scope-seoul"];
    const organization = createOrganization({
      organizationId: "organization-one",
      displayName: "Organization One",
      state: "ACTIVE",
    });
    const systemRole = createPrincipalSystemRoleAssignment({
      principalId: "principal-system",
      role: "SYSTEM_ADMIN",
    });
    const scope = createScopeNode({
      scopeNodeId: "scope-seoul",
      organizationId: "organization-one",
      displayName: "Seoul",
      kind: "REGION",
      parentScopeNodeId: null,
      state: "ACTIVE",
    });
    const membership = createOrganizationMembership({
      membershipId: "membership-one",
      organizationId: "organization-one",
      principalId: "principal-one",
      roles,
      assignedScopeNodeIds,
      permissionIds: [],
      state: "ACTIVE",
    });

    roles.push("CUSTOMER");
    assignedScopeNodeIds.push("scope-busan");

    expect(organization.organizationId).toBe("organization-one");
    expect(systemRole).toEqual({
      principalId: "principal-system",
      role: "SYSTEM_ADMIN",
    });
    expect("organizationId" in systemRole).toBe(false);
    expect(scope.organizationId).toBe("organization-one");
    expect(membership.organizationId).toBe("organization-one");
    expect(membership.roles).toEqual(["MANAGER", "EMPLOYEE"]);
    expect(membership.assignedScopeNodeIds).toEqual(["scope-seoul"]);
    for (const record of [organization, systemRole, scope, membership]) {
      expect(Object.isFrozen(record)).toBe(true);
    }
    expect(Object.isFrozen(membership.roles)).toBe(true);
    expect(Object.isFrozen(membership.assignedScopeNodeIds)).toBe(true);
  });

  test("rejects invalid membership combinations and identifiers", () => {
    const base = {
      membershipId: "membership-one",
      organizationId: "organization-one",
      principalId: "principal-one",
      assignedScopeNodeIds: ["scope-one"],
      permissionIds: [],
      state: "ACTIVE" as const,
    };

    expect(() => createOrganization({
      organizationId: " ",
      displayName: "Organization One",
      state: "ACTIVE",
    })).toThrow(TypeError);
    expect(() => createOrganizationMembership({
      ...base,
      roles: ["EMPLOYEE", "EMPLOYEE"],
    })).toThrow(TypeError);
    expect(() => createOrganizationMembership({
      ...base,
      roles: ["MANAGER"],
      assignedScopeNodeIds: [],
    })).toThrow(TypeError);
    expect(() => createOrganizationMembership({
      ...base,
      roles: ["ORG_ADMIN", "MANAGER"],
      assignedScopeNodeIds: [],
    })).not.toThrow();
  });

  test("constructs the minimum frozen resource and service catalog", () => {
    const resource = createResource({
      resourceId: "resource-room-one",
      organizationId: "organization-one",
      primaryScopeNodeId: "scope-seoul",
      displayName: "Room One",
      capacity: { state: "VALUE", value: 4 },
      ownership: { kind: "ORGANIZATION" },
      state: "ACTIVE",
    });
    const additionalScope = createResourceScopeAssignment({
      resourceId: "resource-room-one",
      organizationId: "organization-one",
      scopeNodeId: "scope-busan",
    });
    const pool = createResourcePool({
      resourcePoolId: "pool-rooms",
      organizationId: "organization-one",
      displayName: "Rooms",
      state: "ACTIVE",
    });
    const poolMember = createResourcePoolMembership({
      resourcePoolId: "pool-rooms",
      resourceId: "resource-room-one",
      organizationId: "organization-one",
    });
    const service = createService({
      serviceId: "service-meeting",
      organizationId: "organization-one",
      displayName: "Meeting",
      state: "ACTIVE",
    });
    const offering = createServiceOffering({
      serviceOfferingId: "offering-meeting-seoul",
      organizationId: "organization-one",
      serviceId: "service-meeting",
      scopeNodeId: "scope-seoul",
      displayName: "Seoul Meeting",
      inventoryMode: "ON_DEMAND",
      ownership: { kind: "ORGANIZATION" },
      visibility: "ORGANIZATION",
      priceDefinition: null,
      state: "ACTIVE",
    });

    for (const record of [
      resource,
      additionalScope,
      pool,
      poolMember,
      service,
      offering,
    ]) {
      expect(record.organizationId).toBe("organization-one");
      expect(Object.isFrozen(record)).toBe(true);
    }
    expect(resource.capacity).toEqual({ state: "VALUE", value: 4 });
    expect(Object.isFrozen(resource.capacity)).toBe(true);
    expect(Object.keys(offering).sort()).toEqual([
      "displayName",
      "inventoryMode",
      "organizationId",
      "ownership",
      "priceDefinition",
      "scopeNodeId",
      "serviceId",
      "serviceOfferingId",
      "state",
      "visibility",
    ]);
  });

  test("accepts positive finite capacity or unlimited capacity only", () => {
    const base = {
      resourceId: "resource-room-one",
      organizationId: "organization-one",
      primaryScopeNodeId: "scope-seoul",
      displayName: "Room One",
      ownership: { kind: "ORGANIZATION" as const },
      state: "ACTIVE" as const,
    };

    expect(createResourceCapacity({ state: "VALUE", value: 2 })).toEqual({
      state: "VALUE",
      value: 2,
    });
    expect(createResource({
      ...base,
      capacity: { state: "UNLIMITED" },
    }).capacity).toEqual({ state: "UNLIMITED" });
    for (const value of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(() => createResource({
        ...base,
        capacity: { state: "VALUE", value },
      })).toThrow(TypeError);
    }
  });

  test("copies and freezes explicit inherited values and policy owners", () => {
    const supplied = {
      labels: ["first", "second"],
      nested: { enabled: true },
    };
    const inherited = createInheritedValue({ state: "INHERIT" });
    const value = createInheritedValue({ state: "VALUE", value: supplied });
    const disabled = createInheritedValue({ state: "DISABLED" });
    const unlimited = createInheritedValue({ state: "UNLIMITED" });
    const owner = createPolicyOwnerReference({
      kind: "RESOURCE",
      ownerId: "resource-room-one",
      organizationId: "organization-one",
    });

    supplied.labels[0] = "changed";
    supplied.nested.enabled = false;

    expect(inherited).toEqual({ state: "INHERIT" });
    expect(value).toEqual({
      state: "VALUE",
      value: { labels: ["first", "second"], nested: { enabled: true } },
    });
    expect(disabled).toEqual({ state: "DISABLED" });
    expect(unlimited).toEqual({ state: "UNLIMITED" });
    expect(owner).toEqual({
      kind: "RESOURCE",
      ownerId: "resource-room-one",
      organizationId: "organization-one",
    });
    expect(Object.isFrozen(value)).toBe(true);
    expect(Object.isFrozen(value.value)).toBe(true);
    expect(Object.isFrozen(value.value.labels)).toBe(true);
    expect(Object.isFrozen(value.value.nested)).toBe(true);
    expect(Object.isFrozen(owner)).toBe(true);

    expectTypeOf(value.value).toEqualTypeOf<DeepReadonlyJson<typeof supplied>>();
    expectTypeOf(value.value).toMatchTypeOf<JsonCompatibleValue>();
    if (false) {
      // @ts-expect-error Inherited values expose nested arrays as readonly.
      value.value.labels.push("third");
      // @ts-expect-error Date is not JSON-compatible policy data.
      createInheritedValue({ state: "VALUE", value: new Date() });
      // @ts-expect-error undefined is not JSON-compatible policy data.
      createInheritedValue({ state: "VALUE", value: undefined });
    }
  });

  test("accepts named JSON policy interfaces with deep-readonly output", () => {
    const policy: NamedPolicy = {
      enabled: true,
      labels: ["first", "second"],
      nested: { limit: null },
    };
    const value = createInheritedValue({ state: "VALUE", value: policy });
    const contract: InheritedValue<NamedPolicy> = value;
    const aliasPolicy: NamedPolicyAlias = {
      mode: "bounded",
      thresholds: [{ value: 2 }],
    };
    const aliasValue = createInheritedValue({ state: "VALUE", value: aliasPolicy });
    const aliasContract: InheritedValue<NamedPolicyAlias> = aliasValue;

    expect(contract).toEqual({
      state: "VALUE",
      value: {
        enabled: true,
        labels: ["first", "second"],
        nested: { limit: null },
      },
    });
    expectTypeOf(value.value).toEqualTypeOf<{
      readonly enabled: boolean;
      readonly labels: readonly string[];
      readonly nested: { readonly limit: number | null };
    }>();
    expect(aliasContract).toEqual({
      state: "VALUE",
      value: { mode: "bounded", thresholds: [{ value: 2 }] },
    });
    if (false) {
      // @ts-expect-error Named policy arrays are deeply readonly.
      value.value.labels.push("third");
      // @ts-expect-error Named nested policy fields are deeply readonly.
      value.value.nested.limit = 3;
    }
  });

  test("accepts the public recursive JSON value alias without unbounded expansion", () => {
    const value: JsonCompatibleValue = { nested: ["a", 1, true, null] };
    const created = createInheritedValue({ state: "VALUE", value });
    const emptyJson: JsonCompatibleValue = {};
    const emptyCreated = createInheritedValue({
      state: "VALUE",
      value: emptyJson,
    });
    const contract: InheritedValue<JsonCompatibleValue> = { state: "VALUE", value };

    expect(created).toEqual(contract);
    expect(emptyCreated).toEqual({ state: "VALUE", value: {} });
    expectTypeOf<IsJsonCompatible<JsonCompatibleValue>>().toEqualTypeOf<true>();
    expectTypeOf<
      IsJsonCompatible<{ readonly [key: string]: JsonCompatibleValue }>
    >().toEqualTypeOf<true>();
  });

  test("rejects statically non-JSON policy value types", () => {
    expectTypeOf<IsJsonCompatible<object>>().toEqualTypeOf<false>();
    expectTypeOf<IsJsonCompatible<{}>>().toEqualTypeOf<false>();
    expectTypeOf<
      IsJsonCompatible<NonNullable<unknown>>
    >().toEqualTypeOf<false>();
    expectTypeOf<
      IsJsonCompatible<{ safe: boolean; nested: { values: number[] } }>
    >().toEqualTypeOf<true>();
    expectTypeOf<IsJsonCompatible<unknown>>().toEqualTypeOf<false>();
    expectTypeOf<IsJsonCompatible<any>>().toEqualTypeOf<false>();
    expectTypeOf<IsJsonCompatible<Date>>().toEqualTypeOf<false>();
    expectTypeOf<
      IsJsonCompatible<JsonCompatibleValue | Date>
    >().toEqualTypeOf<false>();

    if (false) {
      // @ts-expect-error Date is not a structurally JSON-compatible policy.
      const dateContract: InheritedValue<Date> = { state: "VALUE", value: new Date() };
      // @ts-expect-error Functions are not JSON-compatible policy data.
      createInheritedValue({ state: "VALUE", value: () => undefined });
      // @ts-expect-error Symbols are not JSON-compatible policy data.
      createInheritedValue({ state: "VALUE", value: Symbol("invalid") });
      // @ts-expect-error BigInts are not JSON-compatible policy data.
      createInheritedValue({ state: "VALUE", value: 1n });
      // @ts-expect-error Nested functions make the complete value incompatible.
      createInheritedValue({ state: "VALUE", value: { nested: { handler: () => undefined } } });
      // @ts-expect-error Nested undefined makes the complete value incompatible.
      createInheritedValue({ state: "VALUE", value: { nested: { limit: undefined } } });
      const unknownValue: unknown = { safe: true };
      // @ts-expect-error unknown is not inferred as compatible JSON data.
      createInheritedValue({ state: "VALUE", value: unknownValue });
      const anyValue: any = { safe: true };
      // @ts-expect-error any is not inferred as compatible JSON data.
      createInheritedValue({ state: "VALUE", value: anyValue });
      const invalidUnion = null as unknown as JsonCompatibleValue | Date;
      // @ts-expect-error A union with Date is not compatible JSON data.
      createInheritedValue({ state: "VALUE", value: invalidUnion });
      const objectValue: object = new Date();
      // @ts-expect-error Broad object annotations cannot establish JSON compatibility.
      createInheritedValue({ state: "VALUE", value: objectValue });
      const emptyBroad: {} = new Date();
      // @ts-expect-error Empty broad annotations cannot establish JSON compatibility.
      createInheritedValue({ state: "VALUE", value: emptyBroad });
      const inferredEmpty = {};
      // @ts-expect-error An inferred empty shape cannot establish JSON compatibility.
      createInheritedValue({ state: "VALUE", value: inferredEmpty });
      void dateContract;
    }

    expect(true).toBe(true);
  });

  test("rejects invalid inherited-value state and value combinations", () => {
    const construct = createInheritedValue as unknown as (input: unknown) => unknown;
    expect(() => construct({ state: "VALUE", value: undefined })).toThrow(TypeError);
    for (const state of ["INHERIT", "DISABLED", "UNLIMITED"] as const) {
      expect(() => construct({ state, value: "unexpected" })).toThrow(TypeError);
    }
    expect(() => construct({
      state: "VALUE",
      value: { callback: () => undefined },
    })).toThrow(TypeError);
  });

  test("rejects accessor records without invoking or rereading getters", () => {
    let organizationReads = 0;
    const organization = {
      displayName: "Organization One",
      state: "ACTIVE",
    } as Record<string, unknown>;
    Object.defineProperty(organization, "organizationId", {
      enumerable: true,
      get() {
        organizationReads += 1;
        return organizationReads === 1 ? "organization-one" : " ";
      },
    });

    let capacityReads = 0;
    const capacity = { state: "VALUE" } as Record<string, unknown>;
    Object.defineProperty(capacity, "value", {
      enumerable: true,
      get() {
        capacityReads += 1;
        return capacityReads === 1 ? 1 : 0;
      },
    });

    let inheritedStateReads = 0;
    const inherited = {} as Record<string, unknown>;
    Object.defineProperty(inherited, "state", {
      enumerable: true,
      get() {
        inheritedStateReads += 1;
        return inheritedStateReads === 1 ? "INHERIT" : "VALUE";
      },
    });

    expect(() => createOrganization(organization as never)).toThrow(TypeError);
    expect(() => createResourceCapacity(capacity as never)).toThrow(TypeError);
    expect(() => createInheritedValueUnchecked(inherited)).toThrow(TypeError);
    expect({ organizationReads, capacityReads, inheritedStateReads }).toEqual({
      organizationReads: 0,
      capacityReads: 0,
      inheritedStateReads: 0,
    });
  });

  test("rejects root proxies before invoking traps for every public constructor", () => {
    const cases: readonly [string, PublicConstructor, object][] = [
      ["organization", createOrganization, {
        organizationId: "organization-one",
        displayName: "Organization One",
        state: "ACTIVE",
      }],
      ["system role", createPrincipalSystemRoleAssignment, {
        principalId: "principal-one",
        role: "SYSTEM_ADMIN",
      }],
      ["scope", createScopeNode, {
        scopeNodeId: "scope-one",
        organizationId: "organization-one",
        displayName: "Scope One",
        kind: "LOCATION",
        parentScopeNodeId: null,
        state: "ACTIVE",
      }],
      ["membership", createOrganizationMembership, {
        membershipId: "membership-one",
        organizationId: "organization-one",
        principalId: "principal-one",
        roles: ["CUSTOMER"],
        assignedScopeNodeIds: [],
        state: "ACTIVE",
      }],
      ["capacity", createResourceCapacity, { state: "VALUE", value: 1 }],
      ["resource", createResource, {
        resourceId: "resource-one",
        organizationId: "organization-one",
        primaryScopeNodeId: "scope-one",
        displayName: "Resource One",
        capacity: { state: "VALUE", value: 1 },
        state: "ACTIVE",
      }],
      ["resource scope", createResourceScopeAssignment, {
        resourceId: "resource-one",
        organizationId: "organization-one",
        scopeNodeId: "scope-two",
      }],
      ["pool", createResourcePool, {
        resourcePoolId: "pool-one",
        organizationId: "organization-one",
        displayName: "Pool One",
        state: "ACTIVE",
      }],
      ["pool membership", createResourcePoolMembership, {
        resourcePoolId: "pool-one",
        resourceId: "resource-one",
        organizationId: "organization-one",
      }],
      ["service", createService, {
        serviceId: "service-one",
        organizationId: "organization-one",
        displayName: "Service One",
        state: "ACTIVE",
      }],
      ["offering", createServiceOffering, {
        serviceOfferingId: "offering-one",
        organizationId: "organization-one",
        serviceId: "service-one",
        scopeNodeId: "scope-one",
        displayName: "Offering One",
        inventoryMode: "ON_DEMAND",
        state: "ACTIVE",
      }],
      ["inherited value", createInheritedValueUnchecked, { state: "INHERIT" }],
      ["policy owner", createPolicyOwnerReference, {
        kind: "ORGANIZATION",
        ownerId: "organization-one",
        organizationId: "organization-one",
      }],
    ];

    for (const [name, construct, input] of cases) {
      const proxy = createProxyVariants(input)[0]!;
      expect(() => construct(proxy.value as never), name).toThrow(TypeError);
      expect(proxy.trapCount(), name).toBe(0);
    }
  });

  test("rejects benign, throwing, and revoked root proxies without invoking traps", () => {
    const input = {
      organizationId: "organization-one",
      displayName: "Organization One",
      state: "ACTIVE",
    };

    for (const variant of createProxyVariants(input)) {
      expect(() => createOrganization(variant.value as never), variant.name).toThrow(TypeError);
      expect(variant.trapCount(), variant.name).toBe(0);
    }
  });

  test("rejects proxied membership arrays without invoking traps", () => {
    for (const field of ["roles", "assignedScopeNodeIds"] as const) {
      const target = field === "roles" ? ["CUSTOMER"] : ["scope-one"];
      for (const variant of createProxyVariants(target)) {
        const input = {
          membershipId: "membership-one",
          organizationId: "organization-one",
          principalId: "principal-one",
          roles: ["CUSTOMER"] as OrganizationRole[],
          assignedScopeNodeIds: ["scope-one"],
          permissionIds: [],
          state: "ACTIVE" as const,
          [field]: variant.value,
        };
        expect(() => createOrganizationMembership(input), `${field} ${variant.name}`).toThrow(
          TypeError,
        );
        expect(variant.trapCount(), `${field} ${variant.name}`).toBe(0);
      }
    }
  });

  test("rejects proxied nested JSON arrays and objects without invoking traps", () => {
    for (const target of [{ enabled: true }, ["first"]] as const) {
      for (const variant of createProxyVariants(target)) {
        const value = target instanceof Array
          ? { nested: { labels: variant.value } }
          : { nested: variant.value };
        expect(
          () => createInheritedValueUnchecked({ state: "VALUE", value }),
          variant.name,
        ).toThrow(TypeError);
        expect(variant.trapCount(), variant.name).toBe(0);
      }
    }
  });
});
