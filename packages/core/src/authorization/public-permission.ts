import {
  snapshotPlainArray,
  snapshotPlainRecord,
} from "../internal/plain-data.js";
import { createPermissionId } from "./permission-id.js";

export const CORE_PUBLIC_PERMISSION_IDS = Object.freeze([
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
] as const);

export type CorePublicPermissionId = (typeof CORE_PUBLIC_PERMISSION_IDS)[number];
export type ExtensionPublicPermissionId =
  `reserbase.extension.${string}.${string}`;
export type PublicPermissionId =
  | CorePublicPermissionId
  | ExtensionPublicPermissionId;

export interface PublicPermission {
  readonly effect: "ALLOW";
  readonly permissionId: PublicPermissionId;
}

export type PublicOrganizationRole =
  | "ORG_ADMIN"
  | "MANAGER"
  | "EMPLOYEE"
  | "CUSTOMER";

export type PublicAuthorityRequirement =
  | {
      readonly kind: "SYSTEM";
      readonly role: "SYSTEM_ADMIN";
    }
  | {
      readonly kind: "ORGANIZATION";
      readonly roles: readonly PublicOrganizationRole[];
    }
  | {
      readonly kind: "SCOPE";
      readonly roles: readonly PublicOrganizationRole[];
      readonly target: "TARGET_SCOPE" | "EVERY_AFFECTED_SCOPE";
    }
  | {
      readonly kind: "RESOURCE";
      readonly roles: readonly PublicOrganizationRole[];
      readonly target: "TARGET_RESOURCE" | "EVERY_AFFECTED_RESOURCE";
    }
  | {
      readonly kind: "OWNERSHIP";
      readonly relation:
        | "REQUEST_PRINCIPAL"
        | "CATALOG_PRINCIPAL_OWNER"
        | "BOOKING_CREATOR_OR_PARTICIPANT"
        | "BOOKING_SERIES_OWNER"
        | "WAITLIST_ENTRY_OWNER";
    };

export interface PublicAuthorizationAlternative {
  readonly permissionIds: readonly PublicPermissionId[];
  readonly authority: PublicAuthorityRequirement;
}

export interface PublicAuthorizationRequirement {
  readonly alternatives: readonly PublicAuthorizationAlternative[];
}

export interface PublicAuthorizationAlternativeInput {
  readonly permissionIds: readonly string[];
  readonly authority: PublicAuthorityRequirement;
}

export interface PublicAuthorizationRequirementInput {
  readonly alternatives: readonly PublicAuthorizationAlternativeInput[];
}

const CORE_PERMISSION_ID_SET = new Set<string>(CORE_PUBLIC_PERMISSION_IDS);
const PUBLIC_ORGANIZATION_ROLES = new Set<string>([
  "ORG_ADMIN",
  "MANAGER",
  "EMPLOYEE",
  "CUSTOMER",
]);
const OWNERSHIP_RELATIONS = new Set<string>([
  "REQUEST_PRINCIPAL",
  "CATALOG_PRINCIPAL_OWNER",
  "BOOKING_CREATOR_OR_PARTICIPANT",
  "BOOKING_SERIES_OWNER",
  "WAITLIST_ENTRY_OWNER",
]);
const MAX_PERMISSION_SET_SIZE = 256;
const MAX_AUTHORIZATION_ALTERNATIVES = 32;

function invalidPublicPermission(reason: string): never {
  throw new TypeError(`Public permission ${reason}.`);
}

function requireExactKeys(
  record: Readonly<Record<string, unknown>>,
  keys: readonly string[],
  label: string,
): void {
  const actual = Object.keys(record);
  if (
    actual.length !== keys.length
    || actual.some((key) => !keys.includes(key))
  ) {
    invalidPublicPermission(`${label} has an invalid shape`);
  }
}

function createPermissionIdForRegistry(input: unknown): PublicPermissionId {
  if (typeof input !== "string") {
    invalidPublicPermission("identifier must be a string");
  }
  const permissionId = createPermissionId(input);
  if (
    !CORE_PERMISSION_ID_SET.has(permissionId)
    && !permissionId.startsWith("reserbase.extension.")
  ) {
    invalidPublicPermission("identifier is not registered");
  }
  return permissionId as PublicPermissionId;
}

function snapshotRoles(input: unknown): readonly PublicOrganizationRole[] {
  const values = snapshotPlainArray(input, "Public authority roles", 4);
  if (values.length === 0) {
    invalidPublicPermission("authority must contain at least one role");
  }
  const roles = values.map((value) => {
    if (typeof value !== "string" || !PUBLIC_ORGANIZATION_ROLES.has(value)) {
      return invalidPublicPermission("authority contains an invalid role");
    }
    return value as PublicOrganizationRole;
  });
  if (new Set(roles).size !== roles.length) {
    invalidPublicPermission("authority contains a duplicate role");
  }
  return Object.freeze(roles);
}

function snapshotAuthority(input: unknown): PublicAuthorityRequirement {
  const authority = snapshotPlainRecord(input, "Public authority");
  switch (authority.kind) {
    case "SYSTEM": {
      requireExactKeys(authority, ["kind", "role"], "authority");
      if (authority.role !== "SYSTEM_ADMIN") {
        invalidPublicPermission("system authority has an invalid role");
      }
      return Object.freeze({ kind: "SYSTEM", role: "SYSTEM_ADMIN" });
    }
    case "ORGANIZATION": {
      requireExactKeys(authority, ["kind", "roles"], "authority");
      return Object.freeze({
        kind: "ORGANIZATION",
        roles: snapshotRoles(authority.roles),
      });
    }
    case "SCOPE": {
      requireExactKeys(authority, ["kind", "roles", "target"], "authority");
      if (
        authority.target !== "TARGET_SCOPE"
        && authority.target !== "EVERY_AFFECTED_SCOPE"
      ) {
        invalidPublicPermission("scope authority has an invalid target");
      }
      return Object.freeze({
        kind: "SCOPE",
        roles: snapshotRoles(authority.roles),
        target: authority.target,
      });
    }
    case "RESOURCE": {
      requireExactKeys(authority, ["kind", "roles", "target"], "authority");
      if (
        authority.target !== "TARGET_RESOURCE"
        && authority.target !== "EVERY_AFFECTED_RESOURCE"
      ) {
        invalidPublicPermission("resource authority has an invalid target");
      }
      return Object.freeze({
        kind: "RESOURCE",
        roles: snapshotRoles(authority.roles),
        target: authority.target,
      });
    }
    case "OWNERSHIP": {
      requireExactKeys(authority, ["kind", "relation"], "authority");
      if (
        typeof authority.relation !== "string"
        || !OWNERSHIP_RELATIONS.has(authority.relation)
      ) {
        invalidPublicPermission("ownership authority has an invalid relation");
      }
      return Object.freeze({
        kind: "OWNERSHIP",
        relation: authority.relation as Extract<
          PublicAuthorityRequirement,
          { readonly kind: "OWNERSHIP" }
        >["relation"],
      });
    }
    default:
      return invalidPublicPermission("authority kind is invalid");
  }
}

function snapshotPermissionIds(input: unknown): readonly PublicPermissionId[] {
  const values = snapshotPlainArray(
    input,
    "Public permission identifiers",
    MAX_PERMISSION_SET_SIZE,
  );
  if (values.length === 0) {
    invalidPublicPermission("alternative must contain at least one identifier");
  }
  const permissionIds = values.map(createPermissionIdForRegistry);
  if (new Set(permissionIds).size !== permissionIds.length) {
    invalidPublicPermission("alternative contains a duplicate identifier");
  }
  return Object.freeze(permissionIds);
}

export function createPublicPermission(input: string): PublicPermission {
  return Object.freeze({
    effect: "ALLOW",
    permissionId: createPermissionIdForRegistry(input),
  });
}

export function isPublicPermissionId(input: string): input is PublicPermissionId {
  try {
    createPermissionIdForRegistry(input);
    return true;
  } catch {
    return false;
  }
}

export function createPublicPermissionSet(
  groups: readonly (readonly string[])[],
): readonly PublicPermission[] {
  const permissionGroups = snapshotPlainArray(
    groups,
    "Public permission groups",
    MAX_PERMISSION_SET_SIZE,
  );
  const seen = new Set<PublicPermissionId>();
  const permissions: PublicPermission[] = [];
  for (const group of permissionGroups) {
    const values = snapshotPlainArray(
      group,
      "Public permission group",
      MAX_PERMISSION_SET_SIZE,
    );
    for (const value of values) {
      const permission = createPublicPermission(value as never);
      if (!seen.has(permission.permissionId)) {
        seen.add(permission.permissionId);
        permissions.push(permission);
      }
      if (permissions.length > MAX_PERMISSION_SET_SIZE) {
        invalidPublicPermission("set contains too many identifiers");
      }
    }
  }
  return Object.freeze(permissions);
}

export function createPublicAuthorizationRequirement(
  input: PublicAuthorizationRequirementInput,
): PublicAuthorizationRequirement {
  const requirement = snapshotPlainRecord(
    input,
    "Public authorization requirement",
  );
  requireExactKeys(requirement, ["alternatives"], "authorization requirement");
  const values = snapshotPlainArray(
    requirement.alternatives,
    "Public authorization alternatives",
    MAX_AUTHORIZATION_ALTERNATIVES,
  );
  if (values.length === 0) {
    invalidPublicPermission("requirement must contain at least one alternative");
  }
  const alternatives = values.map((value) => {
    const alternative = snapshotPlainRecord(
      value,
      "Public authorization alternative",
    );
    requireExactKeys(
      alternative,
      ["permissionIds", "authority"],
      "authorization alternative",
    );
    return Object.freeze({
      permissionIds: snapshotPermissionIds(alternative.permissionIds),
      authority: snapshotAuthority(alternative.authority),
    });
  });
  return Object.freeze({ alternatives: Object.freeze(alternatives) });
}
