import { createHash } from "node:crypto";

import {
  createOrganization,
  requireCreatedOperationScope,
  requireIdentifier,
  type CreateOrganizationInput,
  type Organization,
  type SystemOperationScope,
} from "@reserbase/core";
import {
  REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
  createSystemAuditService,
} from "@reserbase/server";
import {
  createTypeOrmSystemAuditRepository,
  runInTransaction,
} from "@reserbase/typeorm";
import type { DataSource, EntityManager } from "typeorm";

const REFERENCE_DELIVERY_PERMISSION_IDS = Object.freeze([
  "reserbase.payment.manage",
  "reserbase.refund.manage",
] as const);

type PrincipalRow = Readonly<{
  kind: "principal";
  principalId: string;
}>;

type MembershipRow = Readonly<{
  membershipId: string;
  organizationId: string;
  permissionIds: readonly string[];
  principalId: string;
  roles: readonly string[];
  state: string;
}>;

function deliveryMembershipId(organizationId: string) {
  const purpose = "reserbase-reference-delivery-membership-v1";
  return createHash("sha256")
    .update(`${purpose.length}:${purpose}`)
    .update(`${organizationId.length}:${organizationId}`)
    .digest("hex");
}

function hasExactValues(
  actual: readonly string[],
  expected: readonly string[],
) {
  return actual.length === expected.length
    && expected.every((value) => actual.includes(value));
}

function authorityScopeMismatch(): never {
  throw new TypeError(
    "Reference delivery service authority does not match the required active scope.",
  );
}

function usesRowLocks(dataSource: DataSource) {
  return dataSource.options.type === "postgres"
    || dataSource.options.type === "mysql";
}

function deliveryTransactionIsolation(dataSource: DataSource) {
  return usesRowLocks(dataSource) ? "READ COMMITTED" as const : undefined;
}

export async function findReferenceDeliveryOnboardingRecovery(
  dataSource: DataSource,
  suppliedInput: CreateOrganizationInput,
): Promise<Organization | null> {
  if (
    typeof dataSource !== "object"
    || dataSource === null
    || !dataSource.isInitialized
  ) {
    throw new TypeError(
      "Reference delivery service recovery requires an initialized DataSource.",
    );
  }
  const expected = createOrganization(suppliedInput);
  if (expected.state !== "ACTIVE") return null;
  return runInTransaction(dataSource, async (manager) => {
    const existing = await manager.getRepository<Organization>(
      "ReserbaseOrganization",
    ).findOneBy({ organizationId: expected.organizationId });
    if (
      existing === null
      || existing.displayName !== expected.displayName
      || existing.state !== expected.state
    ) {
      return null;
    }
    const authorityCount = await manager.getRepository(
      "ReserbaseMembership",
    ).countBy({
      organizationId: expected.organizationId,
      principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
    });
    return authorityCount === 0 ? expected : null;
  }, deliveryTransactionIsolation(dataSource));
}

async function requireLockedActiveOrganization(
  manager: EntityManager,
  organizationId: string,
) {
  const query = manager.getRepository<Organization>(
    "ReserbaseOrganization",
  ).createQueryBuilder("organization").where({ organizationId });
  if (usesRowLocks(manager.connection)) {
    query.setLock("pessimistic_write");
  }
  const organization = await query.getOne();
  if (organization === null || organization.state !== "ACTIVE") {
    throw new TypeError(
      "Reference delivery service provisioning requires an active organization.",
    );
  }
}

async function requireExpectedMembership(
  manager: EntityManager,
  organizationId: string,
  membershipId: string,
) {
  const memberships = await manager.getRepository<MembershipRow>(
    "ReserbaseMembership",
  ).findBy({
    organizationId,
    principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
  });
  if (memberships.length !== 1) authorityScopeMismatch();
  const membership = memberships[0]!;
  const assignmentCount = await manager.getRepository(
    "ReserbaseMembershipScopeAssignment",
  ).countBy({ organizationId, membershipId: membership.membershipId });
  if (
    membership.membershipId !== membershipId
    || membership.state !== "ACTIVE"
    || assignmentCount !== 0
    || !hasExactValues(membership.roles, ["ORG_ADMIN"])
    || !hasExactValues(
      membership.permissionIds,
      REFERENCE_DELIVERY_PERMISSION_IDS,
    )
  ) {
    authorityScopeMismatch();
  }
}

export async function provisionReferenceDeliveryServiceAuthority(
  dataSource: DataSource,
  suppliedOrganizationId: string,
  suppliedScope: SystemOperationScope,
): Promise<void> {
  if (
    typeof dataSource !== "object"
    || dataSource === null
    || !dataSource.isInitialized
  ) {
    throw new TypeError(
      "Reference delivery service provisioning requires an initialized DataSource.",
    );
  }
  const scope = requireCreatedOperationScope(suppliedScope);
  if (scope.kind !== "SYSTEM") {
    throw new TypeError(
      "Reference delivery service provisioning requires a system operation scope.",
    );
  }
  const organizationId = requireIdentifier(suppliedOrganizationId);
  const membershipId = deliveryMembershipId(organizationId);
  await runInTransaction(dataSource, async (manager) => {
    await requireLockedActiveOrganization(manager, organizationId);

    const principals = manager.getRepository<PrincipalRow>(
      "ReserbasePrincipal",
    );
    await principals.createQueryBuilder().insert().values({
      kind: "principal",
      principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
    }).orIgnore().execute();
    const principal = await principals.findOneBy({
      principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
    });
    if (principal === null || principal.kind !== "principal") {
      authorityScopeMismatch();
    }

    const memberships = manager.getRepository<MembershipRow>(
      "ReserbaseMembership",
    );
    const existing = await memberships.findBy({
      organizationId,
      principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
    });
    if (existing.length === 0) {
      await memberships.createQueryBuilder().insert().values({
        membershipId,
        organizationId,
        permissionIds: REFERENCE_DELIVERY_PERMISSION_IDS,
        principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
        roles: ["ORG_ADMIN"],
        state: "ACTIVE",
      }).orIgnore().execute();
    }
    await requireExpectedMembership(manager, organizationId, membershipId);
    if (existing.length === 0) {
      await createSystemAuditService({
        store: createTypeOrmSystemAuditRepository(dataSource, manager),
      }).append(scope, {
        action: "membership.created",
        target: { type: "membership", id: membershipId },
        changeSummary: {
          operationId: "systemOrganization.create",
          organizationId,
          principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
          roles: ["ORG_ADMIN"],
          permissionIds: REFERENCE_DELIVERY_PERMISSION_IDS,
          assignedScopeNodeIds: [],
        },
      });
    }
  }, deliveryTransactionIsolation(dataSource));
}
