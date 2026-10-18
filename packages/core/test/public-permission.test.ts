import { describe, expect, test } from "vitest";

import {
  CORE_PUBLIC_PERMISSION_IDS,
  createPublicAuthorizationRequirement,
  createPublicPermission,
  createPublicPermissionSet,
} from "../src/index.js";

const EXPECTED_CORE_PERMISSION_IDS = [
  "reserbase.system-organization.read",
  "reserbase.system-organization.manage",
  "reserbase.organization.read",
  "reserbase.organization.manage",
  "reserbase.scope.read",
  "reserbase.scope.manage",
  "reserbase.membership.read",
  "reserbase.membership.manage",
  "reserbase.catalog.read",
  "reserbase.catalog.manage",
  "reserbase.catalog.publish",
  "reserbase.policy.read",
  "reserbase.policy.manage",
  "reserbase.schedule.read",
  "reserbase.schedule.manage",
  "reserbase.occurrence.read",
  "reserbase.occurrence.manage",
  "reserbase.booking.read",
  "reserbase.booking.create",
  "reserbase.booking.manage",
  "reserbase.booking.approve",
  "reserbase.booking.assign",
  "reserbase.booking-series.read",
  "reserbase.booking-series.create",
  "reserbase.booking-series.manage",
  "reserbase.waitlist.read",
  "reserbase.waitlist.join",
  "reserbase.waitlist.manage",
  "reserbase.webhook.read",
  "reserbase.webhook.manage",
  "reserbase.payment.create",
  "reserbase.payment.manage",
  "reserbase.refund.manage",
  "reserbase.notification.read",
  "reserbase.notification.manage",
  "reserbase.provider.read",
  "reserbase.dead-letter.read",
  "reserbase.dead-letter.manage",
  "reserbase.audit.read",
  "reserbase.user.read",
  "reserbase.user.manage",
  "reserbase.auth-session.read",
  "reserbase.auth-session.manage",
  "reserbase.multi-factor.read",
  "reserbase.multi-factor.manage",
  "reserbase.oauth-client.read",
  "reserbase.oauth-client.manage",
  "reserbase.signing-key.read",
  "reserbase.signing-key.manage",
  "reserbase.external-identity.read",
  "reserbase.external-identity.manage",
  "reserbase.api-credential.read",
  "reserbase.api-credential.manage",
  "reserbase.application-password.read",
  "reserbase.application-password.manage",
] as const;

describe("public permission contracts", () => {
  test("publishes the exact closed core permission registry", () => {
    expect(CORE_PUBLIC_PERMISSION_IDS).toEqual(EXPECTED_CORE_PERMISSION_IDS);
    expect(new Set(CORE_PUBLIC_PERMISSION_IDS).size).toBe(55);
    expect(Object.isFrozen(CORE_PUBLIC_PERMISSION_IDS)).toBe(true);
  });

  test("creates immutable normalized core and extension permissions", () => {
    const corePermission = createPublicPermission("reserbase.catalog.publish");
    const extensionPermission = createPublicPermission(
      "reserbase.extension.vehicle-service.manage",
    );

    expect(corePermission).toEqual({
      effect: "ALLOW",
      permissionId: "reserbase.catalog.publish",
    });
    expect(extensionPermission).toEqual({
      effect: "ALLOW",
      permissionId: "reserbase.extension.vehicle-service.manage",
    });
    expect(Object.isFrozen(corePermission)).toBe(true);
    expect(Object.isFrozen(extensionPermission)).toBe(true);

    for (const invalid of [
      "reserbase.catalog.unknown",
      "reserbase.Catalog.publish",
      "reserbase.catalog.publish ",
      "reserbase.extension.Vehicle-service.manage",
      "reserbase.extension.vehicle--service.manage",
      `reserbase.extension.${"a".repeat(65)}.manage`,
    ]) {
      expect(() => createPublicPermission(invalid)).toThrow(TypeError);
    }
  });

  test("unions positive grants additively without exposing deny rules", () => {
    const membershipA = [
      "reserbase.catalog.read",
      "reserbase.catalog.publish",
    ];
    const membershipB = [
      "reserbase.catalog.publish",
      "reserbase.booking.create",
    ];

    const permissions = createPublicPermissionSet([membershipA, membershipB]);
    membershipA[0] = "reserbase.audit.read";
    membershipB.push("reserbase.audit.read");

    expect(permissions).toEqual([
      { effect: "ALLOW", permissionId: "reserbase.catalog.read" },
      { effect: "ALLOW", permissionId: "reserbase.catalog.publish" },
      { effect: "ALLOW", permissionId: "reserbase.booking.create" },
    ]);
    expect(Object.isFrozen(permissions)).toBe(true);
    expect(permissions.every(Object.isFrozen)).toBe(true);
    expect(() => createPublicPermission({
      effect: "DENY",
      permissionId: "reserbase.catalog.read",
    } as never)).toThrow(TypeError);
    expect(() => createPublicPermissionSet([[{
      effect: "DENY",
      permissionId: "reserbase.catalog.read",
    } as never]])).toThrow(TypeError);
  });

  test("requires explicit current authority in every positive alternative", () => {
    const authorityCases = [
      {
        kind: "SYSTEM" as const,
        role: "SYSTEM_ADMIN" as const,
      },
      {
        kind: "ORGANIZATION" as const,
        roles: ["ORG_ADMIN" as const],
      },
      {
        kind: "SCOPE" as const,
        roles: ["ORG_ADMIN" as const, "MANAGER" as const],
        target: "TARGET_SCOPE" as const,
      },
      {
        kind: "RESOURCE" as const,
        roles: ["ORG_ADMIN" as const, "MANAGER" as const, "EMPLOYEE" as const],
        target: "EVERY_AFFECTED_RESOURCE" as const,
      },
      {
        kind: "OWNERSHIP" as const,
        relation: "CATALOG_PRINCIPAL_OWNER" as const,
      },
    ];

    for (const authority of authorityCases) {
      const requirement = createPublicAuthorizationRequirement({
        alternatives: [{
          authority,
          permissionIds: ["reserbase.catalog.manage"],
        }],
      });
      expect(requirement.alternatives[0]?.authority.kind).toBe(authority.kind);
      expect(Object.isFrozen(requirement)).toBe(true);
      expect(Object.isFrozen(requirement.alternatives)).toBe(true);
      expect(Object.isFrozen(requirement.alternatives[0])).toBe(true);
      expect(Object.isFrozen(requirement.alternatives[0]?.authority)).toBe(true);
    }

    expect(() => createPublicAuthorizationRequirement({
      alternatives: [{
        permissionIds: ["reserbase.catalog.manage"],
      } as never],
    })).toThrow(TypeError);
  });

  test("keeps organization management and member publication as explicit alternatives", () => {
    const callerRoles = ["ORG_ADMIN" as const, "MANAGER" as const];
    const requirement = createPublicAuthorizationRequirement({
      alternatives: [
        {
          permissionIds: ["reserbase.catalog.manage"],
          authority: {
            kind: "SCOPE",
            roles: callerRoles,
            target: "TARGET_SCOPE",
          },
        },
        {
          permissionIds: ["reserbase.catalog.publish"],
          authority: {
            kind: "OWNERSHIP",
            relation: "CATALOG_PRINCIPAL_OWNER",
          },
        },
      ],
    });
    callerRoles.pop();

    expect(requirement).toEqual({
      alternatives: [
        {
          permissionIds: ["reserbase.catalog.manage"],
          authority: {
            kind: "SCOPE",
            roles: ["ORG_ADMIN", "MANAGER"],
            target: "TARGET_SCOPE",
          },
        },
        {
          permissionIds: ["reserbase.catalog.publish"],
          authority: {
            kind: "OWNERSHIP",
            relation: "CATALOG_PRINCIPAL_OWNER",
          },
        },
      ],
    });
  });

  test("rejects duplicate permissions and arbitrary rule shapes", () => {
    expect(() => createPublicAuthorizationRequirement({
      alternatives: [{
        permissionIds: [
          "reserbase.catalog.manage",
          "reserbase.catalog.manage",
        ],
        authority: {
          kind: "ORGANIZATION",
          roles: ["ORG_ADMIN"],
        },
      }],
    })).toThrow(/duplicate/i);
    expect(() => createPublicAuthorizationRequirement({
      alternatives: [],
    })).toThrow(TypeError);
    expect(() => createPublicAuthorizationRequirement({
      alternatives: [{
        effect: "DENY",
        permissionIds: ["reserbase.catalog.manage"],
        authority: {
          kind: "ORGANIZATION",
          roles: ["ORG_ADMIN"],
        },
      } as never],
    })).toThrow(TypeError);
  });
});
