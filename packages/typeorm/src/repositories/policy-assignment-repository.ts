import { types as utilTypes } from "node:util";

import {
  createInheritedValue,
  createPolicyOwnerReference,
  requireIdentifier,
  requirePolicyKey,
  requireTrustedOrganizationId,
  type JsonCompatibleValue,
  type LoadPolicyResolutionInput,
  type PolicyAssignment,
  type PolicyAssignmentRepository,
  type PolicyOwnerReference,
  type PolicyResolutionLocalOwner,
  type PolicyResolutionScope,
  type ResolveInheritedPolicyInput,
} from "@reserbase/core";
import type { DataSource, EntityManager } from "typeorm";

import {
  policyAssignmentEntityName,
  type PolicyAssignmentRecord,
} from "../entities/policy-assignment.js";
import { organizationEntityName } from "../entities/organization.js";
import { resourceEntityName } from "../entities/resource.js";
import { scopeAncestryEntityName } from "../entities/scope-ancestry.js";
import { scopeNodeEntityName } from "../entities/scope-node.js";
import { serviceOfferingEntityName } from "../entities/service-offering.js";
import { exactIdentityComparison } from "./exact-identity.js";
import {
  normalizeForeignKeyFailure,
  tenantRecordNotFound,
} from "./repository-errors.js";
import { repositoryTransactionAccess } from "./transaction.js";
import { applyActiveOfferingAudience } from "./offering-invitations.js";

const unsafeAssignmentKeys = new Set(["__proto__", "constructor", "prototype"]);

function snapshotAssignment(
  input: PolicyAssignment,
): Readonly<Record<string, unknown>> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new TypeError("Policy assignment must be a plain data object.");
  }
  if (utilTypes.isProxy(input)) {
    throw new TypeError("Policy assignment must not be a Proxy.");
  }
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError("Policy assignment must be a plain data object.");
  }
  const snapshot = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== "string" || unsafeAssignmentKeys.has(key)) {
      throw new TypeError("Policy assignment contains an unsafe key.");
    }
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (descriptor === undefined || !("value" in descriptor)) {
      throw new TypeError("Policy assignment must contain data properties only.");
    }
    Object.defineProperty(snapshot, key, {
      configurable: false,
      enumerable: true,
      value: descriptor.value,
      writable: false,
    });
  }
  return Object.freeze(snapshot);
}

function validatedOwner(
  organizationId: string,
  owner: PolicyOwnerReference,
): PolicyOwnerReference {
  const snapshot = createPolicyOwnerReference(owner);
  const validated = createPolicyOwnerReference({
    organizationId: requireIdentifier(snapshot.organizationId),
    kind: snapshot.kind,
    ownerId: requireIdentifier(snapshot.ownerId),
  });
  if (validated.organizationId !== organizationId) {
    throw tenantRecordNotFound();
  }
  return validated;
}

async function requireOwner(
  manager: EntityManager,
  owner: PolicyOwnerReference,
): Promise<void> {
  const ownerEntities = {
    ORGANIZATION: [organizationEntityName, "organizationId"],
    SCOPE: [scopeNodeEntityName, "scopeNodeId"],
    RESOURCE: [resourceEntityName, "resourceId"],
    OFFERING: [serviceOfferingEntityName, "serviceOfferingId"],
  } as const;
  const [entityName, identifierProperty] = ownerEntities[owner.kind];
  const exact = (left: string, right: string) => exactIdentityComparison(manager.connection, left, right);
  const exists = await manager.getRepository(entityName).createQueryBuilder("owner")
    .where(exact("owner.organizationId", ":organizationId"), { organizationId: owner.organizationId })
    .andWhere(exact(`owner.${identifierProperty}`, ":ownerId"), { ownerId: owner.ownerId }).getExists();
  if (!exists) throw tenantRecordNotFound();
}

function validatedValue(value: unknown): PolicyAssignment["value"] {
  const validate = createInheritedValue as (
    input: object,
  ) => PolicyAssignment["value"];
  return validate(value as object);
}

function assignmentRecord(assignment: PolicyAssignment): PolicyAssignmentRecord {
  return Object.freeze({
    organizationId: assignment.owner.organizationId,
    ownerKind: assignment.owner.kind,
    ownerId: assignment.owner.ownerId,
    policyKey: assignment.policyKey,
    state: assignment.value.state,
    value: assignment.value.state === "VALUE"
      ? JSON.stringify(assignment.value.value)
      : null,
  });
}

function assignmentFromRow(row: PolicyAssignmentRecord): PolicyAssignment {
  const state: unknown = row.state;
  let value: PolicyAssignment["value"];
  if (state === "VALUE") {
    if (typeof row.value !== "string") {
      throw new TypeError("Stored policy VALUE must contain serialized JSON.");
    }
    let parsed: JsonCompatibleValue;
    try {
      parsed = JSON.parse(row.value) as JsonCompatibleValue;
    } catch (error) {
      throw new TypeError("Stored policy VALUE must contain valid JSON.", {
        cause: error,
      });
    }
    value = validatedValue({ state, value: parsed });
  } else {
    if (row.value !== null) {
      throw new TypeError(`Stored policy ${String(state)} must not contain a value.`);
    }
    value = validatedValue({ state });
  }
  return Object.freeze({
    owner: createPolicyOwnerReference({
      organizationId: requireIdentifier(row.organizationId),
      kind: row.ownerKind,
      ownerId: requireIdentifier(row.ownerId),
    }),
    policyKey: requirePolicyKey(row.policyKey),
    value,
  });
}

type RawPolicyScopeRow = Readonly<{
  ancestry_depth: unknown;
  scope_node_id: unknown;
  policy_organization_id: unknown;
  policy_owner_kind: unknown;
  policy_owner_id: unknown;
  policy_key: unknown;
  policy_state: unknown;
  policy_value: unknown;
}>;

function policyRecordFromRaw(row: RawPolicyScopeRow): PolicyAssignmentRecord | null {
  if (row.policy_state === null || row.policy_state === undefined) {
    return null;
  }
  return {
    organizationId: row.policy_organization_id as string,
    ownerKind: row.policy_owner_kind as PolicyAssignmentRecord["ownerKind"],
    ownerId: row.policy_owner_id as string,
    policyKey: row.policy_key as string,
    state: row.policy_state as PolicyAssignmentRecord["state"],
    value: row.policy_value as string | null,
  };
}

function requireNonnegativeDepth(value: unknown): number {
  const depth = typeof value === "string" ? Number(value) : value;
  if (!Number.isSafeInteger(depth) || (depth as number) < 0) {
    throw new TypeError("Stored policy scope depth is invalid.");
  }
  return depth as number;
}

function validatedLoadInput(input: LoadPolicyResolutionInput): Readonly<{
  policyKey: string;
  scopeNodeId: string | null;
  localOwner: PolicyResolutionLocalOwner | null;
}> {
  const policyKey = requirePolicyKey(input.policyKey);
  const scopeNodeId = input.scopeNodeId === undefined
    ? null
    : requireIdentifier(input.scopeNodeId);
  const localInput = input.localOwner;
  let localOwner: PolicyResolutionLocalOwner | null = null;
  if (localInput !== undefined) {
    if (localInput.kind !== "RESOURCE" && localInput.kind !== "OFFERING") {
      throw new TypeError("Local policy owner must be a resource or offering.");
    }
    localOwner = Object.freeze({
      kind: localInput.kind,
      ownerId: requireIdentifier(localInput.ownerId),
    });
  }
  if (scopeNodeId !== null && localOwner !== null) {
    throw new TypeError("Policy resolution accepts one scope or local target.");
  }
  return Object.freeze({ localOwner, policyKey, scopeNodeId });
}

async function loadAssignment(
  manager: EntityManager,
  organizationId: string,
  ownerKind: PolicyAssignmentRecord["ownerKind"],
  ownerId: string,
  policyKey: string,
): Promise<PolicyAssignment | null> {
  const row = await manager.getRepository<PolicyAssignmentRecord>(policyAssignmentEntityName)
    .createQueryBuilder("policy")
    .where(policyIdentityPredicate(manager.connection, "policy."), { organizationId, ownerKind, ownerId, policyKey })
    .getOne();
  return row === null ? null : assignmentFromRow(row);
}

async function scopeForLocalOwner(
  manager: EntityManager,
  organizationId: string,
  localOwner: PolicyResolutionLocalOwner,
): Promise<string> {
  const entityName = localOwner.kind === "RESOURCE"
    ? resourceEntityName
    : serviceOfferingEntityName;
  const identifierProperty = localOwner.kind === "RESOURCE"
    ? "resourceId"
    : "serviceOfferingId";
  const scopeProperty = localOwner.kind === "RESOURCE"
    ? "primaryScopeNodeId"
    : "scopeNodeId";
  const exact = (left: string, right: string) => exactIdentityComparison(manager.connection, left, right);
  const row = await manager.getRepository(entityName).createQueryBuilder("owner")
    .where(exact("owner.organizationId", ":organizationId"), { organizationId })
    .andWhere(exact(`owner.${identifierProperty}`, ":ownerId"), { ownerId: localOwner.ownerId }).getOne();
  if (row === null) {
    throw tenantRecordNotFound();
  }
  return requireIdentifier(row[scopeProperty]);
}

async function loadScopeChain(
  manager: EntityManager,
  organizationId: string,
  scopeNodeId: string | null,
  policyKey: string,
): Promise<readonly PolicyResolutionScope[]> {
  if (scopeNodeId === null) {
    return Object.freeze([]);
  }
  const exact = (left: string, right: string) => exactIdentityComparison(manager.connection, left, right);
  const rows = await manager.createQueryBuilder()
    .select("ancestry.depth", "ancestry_depth")
    .addSelect("scope.scopeNodeId", "scope_node_id")
    .addSelect("policy.organizationId", "policy_organization_id")
    .addSelect("policy.ownerKind", "policy_owner_kind")
    .addSelect("policy.ownerId", "policy_owner_id")
    .addSelect("policy.policyKey", "policy_key")
    .addSelect("policy.state", "policy_state")
    .addSelect("policy.value", "policy_value")
    .from(scopeAncestryEntityName, "ancestry")
    .innerJoin(
      scopeNodeEntityName,
      "scope",
      `${exact("scope.organizationId", "ancestry.organizationId")}
        AND ${exact("scope.scopeNodeId", "ancestry.ancestorScopeNodeId")}`,
    )
    .leftJoin(
      policyAssignmentEntityName,
      "policy",
      `${exact("policy.organizationId", "ancestry.organizationId")}
        AND ${exact("policy.ownerKind", ":scopeOwnerKind")}
        AND ${exact("policy.ownerId", "ancestry.ancestorScopeNodeId")}
        AND ${exact("policy.policyKey", ":policyKey")}`,
      { policyKey, scopeOwnerKind: "SCOPE" },
    )
    .where(exact("ancestry.organizationId", ":organizationId"), { organizationId })
    .andWhere(exact("ancestry.descendantScopeNodeId", ":scopeNodeId"), { scopeNodeId })
    .orderBy("ancestry.depth", "DESC")
    .getRawMany<RawPolicyScopeRow>();
  if (rows.length === 0) {
    throw tenantRecordNotFound();
  }

  const maximumDepth = requireNonnegativeDepth(rows[0]?.ancestry_depth);
  const chain = rows.map((row, index) => {
    const storedDepth = requireNonnegativeDepth(row.ancestry_depth);
    const resolvedScopeNodeId = requireIdentifier(row.scope_node_id);
    if (storedDepth !== maximumDepth - index) {
      throw new TypeError("Stored policy scope chain is not continuous.");
    }
    if (
      index === rows.length - 1
      && (storedDepth !== 0 || resolvedScopeNodeId !== scopeNodeId)
    ) {
      throw new TypeError("Stored policy scope chain does not include its target.");
    }
    const record = policyRecordFromRaw(row);
    return Object.freeze({
      assignment: record === null ? null : assignmentFromRow(record),
      depth: index,
      organizationId,
      scopeNodeId: resolvedScopeNodeId,
    });
  });
  return Object.freeze(chain);
}

async function loadResolutionInput(
  manager: EntityManager,
  organizationId: string,
  input: ReturnType<typeof validatedLoadInput>,
): Promise<ResolveInheritedPolicyInput> {
  const scopeNodeId = input.localOwner === null
    ? input.scopeNodeId
    : await scopeForLocalOwner(manager, organizationId, input.localOwner);
  const organizationAssignment = await loadAssignment(
    manager,
    organizationId,
    "ORGANIZATION",
    organizationId,
    input.policyKey,
  );
  const scopeChain = await loadScopeChain(
    manager,
    organizationId,
    scopeNodeId,
    input.policyKey,
  );
  const localAssignment = input.localOwner === null
    ? null
    : await loadAssignment(
        manager,
        organizationId,
        input.localOwner.kind,
        input.localOwner.ownerId,
        input.policyKey,
      );
  return Object.freeze({
    offeringAssignment: input.localOwner?.kind === "OFFERING"
      ? localAssignment
      : null,
    organizationAssignment,
    policyKey: input.policyKey,
    resourceAssignment: input.localOwner?.kind === "RESOURCE"
      ? localAssignment
      : null,
    scopeChain,
  });
}

const policyIdentityProperties = ["organizationId", "ownerKind", "ownerId", "policyKey"] as const;

function policyIdentityPredicate(dataSource: DataSource, alias = "") {
  return policyIdentityProperties.map((property) =>
    exactIdentityComparison(dataSource, `${alias}${property}`, `:${property}`),
  ).join(" AND ");
}

async function putAssignment(manager: EntityManager, record: PolicyAssignmentRecord): Promise<void> {
  const repository = manager.getRepository<PolicyAssignmentRecord>(policyAssignmentEntityName);
  if (manager.connection.options.type !== "mysql") {
    await repository.upsert(record, [...policyIdentityProperties]);
    return;
  }

  // MySQL identifies duplicates using the installed primary key collation. Lock
  // a duplicate without changing it, then update only an exact identity match.
  const [insert, parameters] = repository.createQueryBuilder().insert().values(record).getQueryAndParameters();
  await manager.query(`${insert} ON DUPLICATE KEY UPDATE \`owner_id\` = \`owner_id\``, parameters);
  const stored = await repository.createQueryBuilder("policy")
    .where(policyIdentityPredicate(manager.connection, "policy."), record)
    .setLock("pessimistic_write").getOne();
  if (stored === null) throw tenantRecordNotFound();
  if (stored.state !== record.state || stored.value !== record.value) {
    await repository.createQueryBuilder().update().set({ state: record.state, value: record.value })
      .where(policyIdentityPredicate(manager.connection), record).execute();
  }
}

function resolutionIsolationLevel(
  dataSource: DataSource,
): "REPEATABLE READ" | "SERIALIZABLE" {
  if (dataSource.options.type === "better-sqlite3") {
    return "SERIALIZABLE";
  }
  if (dataSource.options.type === "postgres" || dataSource.options.type === "mysql") {
    return "REPEATABLE READ";
  }
  throw new TypeError("Policy resolution requires a supported SQL dialect.");
}

export function createPolicyAssignmentRepository(
  dataSource: DataSource,
  suppliedManager?: EntityManager,
): PolicyAssignmentRepository {
  const access = repositoryTransactionAccess(dataSource, suppliedManager);

  return Object.freeze<PolicyAssignmentRepository>({
    async find(context, owner, policyKey) {
      const organizationId = requireTrustedOrganizationId(context);
      const key = requirePolicyKey(policyKey);
      let validated: PolicyOwnerReference;
      try {
        validated = validatedOwner(organizationId, owner);
      } catch (error) {
        if (
          typeof error === "object"
          && error !== null
          && "code" in error
          && error.code === "TENANT_RECORD_NOT_FOUND"
        ) {
          return null;
        }
        throw error;
      }
      return access.read((manager) => loadAssignment(manager, organizationId, validated.kind, validated.ownerId, key));
    },
    async put(context, assignment) {
      const organizationId = requireTrustedOrganizationId(context);
      const snapshot = snapshotAssignment(assignment);
      const owner = validatedOwner(
        organizationId,
        snapshot.owner as PolicyOwnerReference,
      );
      const policyKey = requirePolicyKey(snapshot.policyKey);
      const value = validatedValue(snapshot.value);
      const validated = Object.freeze({ owner, policyKey, value });
      try {
        return await access.write(async (manager) => {
          await requireOwner(manager, owner);
          await putAssignment(manager, assignmentRecord(validated));
          return validated;
        });
      } catch (error) {
        return normalizeForeignKeyFailure(error);
      }
    },
    async remove(context, ownerInput, policyKeyInput) {
      const organizationId = requireTrustedOrganizationId(context);
      const owner = validatedOwner(organizationId, ownerInput);
      const policyKey = requirePolicyKey(policyKeyInput);
      try {
        await access.write(async (manager) => {
          await requireOwner(manager, owner);
          const result = await manager.getRepository(policyAssignmentEntityName).createQueryBuilder().delete()
            .where(policyIdentityPredicate(manager.connection), {
              organizationId, ownerKind: owner.kind, ownerId: owner.ownerId, policyKey,
            }).execute();
          if (result.affected !== 1) {
            throw tenantRecordNotFound();
          }
        });
      } catch (error) {
        return normalizeForeignKeyFailure(error);
      }
    },
    async loadResolutionInput(context, input, audienceOfferingId) {
      const organizationId = requireTrustedOrganizationId(context);
      const validatedInput = validatedLoadInput(input);
      return access.write(async (manager) => {
        if (audienceOfferingId !== undefined) {
          const serviceOfferingId = requireIdentifier(audienceOfferingId);
          const exact = (left: string, right: string) => exactIdentityComparison(manager.connection, left, right);
          if (validatedInput.localOwner?.kind !== "OFFERING" || validatedInput.localOwner.ownerId !== serviceOfferingId
            || !await applyActiveOfferingAudience(manager.getRepository(serviceOfferingEntityName)
              .createQueryBuilder("offering")
              .where(exact("offering.organizationId", ":organizationId"), { organizationId })
              .andWhere(exact("offering.serviceOfferingId", ":serviceOfferingId"), { serviceOfferingId }), "offering",
            context.principal.kind === "principal" ? context.principal.principalId : null).getExists()) {
            throw tenantRecordNotFound();
          }
        }
        return loadResolutionInput(manager, organizationId, validatedInput);
      },
        resolutionIsolationLevel(dataSource),
      );
    },
  });
}
