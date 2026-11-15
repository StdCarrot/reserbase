import { types as utilTypes } from "node:util";

import {
  createOfferingAssignmentPolicy,
  createResourceRequirement,
  requireCreatedOfferingAssignmentPolicy,
  requireCreatedResourceRequirement,
  requireIdentifier,
  requireTrustedOrganizationId,
  type OfferingAssignmentPolicy,
  type OfferingResourceRequirements,
  type ResourceRequirement,
  type ResourceRequirementRepository,
  type TrustedOrganizationContext,
} from "@reserbase/core";
import { In, type DataSource, type EntityManager, type ObjectLiteral } from "typeorm";

import {
  offeringAssignmentPolicyEntityName,
  type OfferingAssignmentPolicyRecord,
} from "../entities/offering-assignment-policy.js";
import {
  resourceRequirementEligibilityEntityName,
  type ResourceRequirementEligibilityRecord,
} from "../entities/resource-requirement-eligibility.js";
import {
  resourceRequirementEntityName,
  type ResourceRequirementRecord,
} from "../entities/resource-requirement.js";
import { resourcePoolMembershipEntityName } from "../entities/resource-pool-membership.js";
import { resourcePoolEntityName } from "../entities/resource-pool.js";
import { resourceEntityName } from "../entities/resource.js";
import { serviceOfferingEntityName } from "../entities/service-offering.js";
import {
  normalizeForeignKeyFailure,
  tenantRecordNotFound,
} from "./repository-errors.js";
import { runInTransaction } from "./transaction.js";

function locksRows(manager: EntityManager) {
  return manager.connection.options.type === "postgres"
    || manager.connection.options.type === "mysql";
}

function compareText(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function requirementRecord(
  requirement: ResourceRequirement,
): ResourceRequirementRecord {
  return {
    organizationId: requirement.organizationId,
    resourceRequirementId: requirement.resourceRequirementId,
    serviceOfferingId: requirement.serviceOfferingId,
    targetKind: requirement.targetKind,
    targetResourceId: requirement.targetKind === "RESOURCE"
      ? requirement.targetId
      : null,
    targetResourcePoolId: requirement.targetKind === "RESOURCE_POOL"
      ? requirement.targetId
      : null,
    resourceCount: requirement.resourceCount,
    capacityUnitsPerResource: requirement.capacityUnitsPerResource,
    capacityUnitBasis: requirement.capacityUnitBasis ?? "PER_BOOKING",
    customerSelectionAllowed: requirement.customerSelectionAllowed,
    deferredPoolCapacity: requirement.deferredPoolCapacity,
    state: "ACTIVE",
  };
}

function requirementValue(
  record: ResourceRequirementRecord,
  eligibleResourceIds: readonly string[],
) {
  return createResourceRequirement({
    organizationId: record.organizationId,
    resourceRequirementId: record.resourceRequirementId,
    serviceOfferingId: record.serviceOfferingId,
    targetKind: record.targetKind,
    targetId: record.targetKind === "RESOURCE"
      ? record.targetResourceId as string
      : record.targetResourcePoolId as string,
    resourceCount: record.resourceCount,
    capacityUnitsPerResource: record.capacityUnitsPerResource,
    capacityUnitBasis: record.capacityUnitBasis,
    customerSelectionAllowed: record.customerSelectionAllowed,
    deferredPoolCapacity: record.deferredPoolCapacity,
    eligibleResourceIds,
  });
}

function requirementList(
  value: readonly ResourceRequirement[],
): readonly ResourceRequirement[] {
  if (
    utilTypes.isProxy(value)
    || !Array.isArray(value)
  ) {
    throw new TypeError("Resource requirements must be a plain data array.");
  }
  const length = Object.getOwnPropertyDescriptor(value, "length");
  if (
    length === undefined
    || !("value" in length)
    || !Number.isSafeInteger(length.value)
    || length.value <= 0
    || length.value > 64
  ) {
    throw new TypeError("Resource requirements must contain from 1 through 64 items.");
  }
  const requirements: ResourceRequirement[] = [];
  for (let index = 0; index < length.value; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (descriptor === undefined || !("value" in descriptor)) {
      throw new TypeError("Resource requirements must be a dense data array.");
    }
    requirements.push(requireCreatedResourceRequirement(
      descriptor.value as ResourceRequirement,
    ));
  }
  if (new Set(requirements.map(({ resourceRequirementId }) => (
    resourceRequirementId
  ))).size !== requirements.length) {
    throw new TypeError("Resource requirement identifiers must be distinct.");
  }
  return Object.freeze(requirements.sort((left, right) => compareText(
    left.resourceRequirementId,
    right.resourceRequirementId,
  )));
}

async function findConfiguration(
  manager: EntityManager,
  organizationId: string,
  serviceOfferingId: string,
): Promise<OfferingResourceRequirements | null> {
  const policyRecord = await manager
    .getRepository(offeringAssignmentPolicyEntityName)
    .findOneBy({ organizationId, serviceOfferingId }) as
      OfferingAssignmentPolicyRecord | null;
  const requirementRecords = await manager
    .getRepository(resourceRequirementEntityName)
    .find({
      where: { organizationId, serviceOfferingId, state: "ACTIVE" },
      order: { resourceRequirementId: "ASC" },
    }) as ResourceRequirementRecord[];
  const requirementIds = requirementRecords.map(({ resourceRequirementId }) => (
    resourceRequirementId
  ));
  const eligibilityRecords = requirementIds.length === 0
    ? []
    : await manager
      .getRepository(resourceRequirementEligibilityEntityName)
      .find({
        where: {
          organizationId,
          resourceRequirementId: In(requirementIds),
        },
        order: { resourceRequirementId: "ASC", resourceId: "ASC" },
      }) as ResourceRequirementEligibilityRecord[];
  if (policyRecord === null && requirementRecords.length === 0) {
    return null;
  }
  if (policyRecord === null || requirementRecords.length === 0) {
    throw new TypeError("Stored offering resource requirements are incomplete.");
  }
  const assignmentPolicy = createOfferingAssignmentPolicy(policyRecord);
  const requirements = Object.freeze(requirementRecords.map((record) => (
    requirementValue(
      record,
      Object.freeze(eligibilityRecords.flatMap((eligibility) => (
        eligibility.resourceRequirementId === record.resourceRequirementId
          ? [eligibility.resourceId]
          : []
      ))),
    )
  )));
  return Object.freeze({ assignmentPolicy, requirements });
}

async function requireEligiblePoolMembers(
  manager: EntityManager,
  organizationId: string,
  requirements: readonly ResourceRequirement[],
) {
  const poolRequirements = requirements.filter((requirement) => (
    requirement.targetKind === "RESOURCE_POOL"
  ));
  if (poolRequirements.length === 0) {
    return;
  }
  const poolIds = [...new Set(poolRequirements.map(({ targetId }) => targetId))]
    .sort(compareText);
  const resourceIds = [...new Set(poolRequirements.flatMap((requirement) => (
    [...requirement.eligibleResourceIds]
  )))].sort(compareText);
  const poolQuery = manager.getRepository(resourcePoolEntityName)
    .createQueryBuilder("pool")
    .where({ organizationId, resourcePoolId: In(poolIds) })
    .orderBy("pool.resourcePoolId", "ASC");
  const resourceQuery = manager.getRepository(resourceEntityName)
    .createQueryBuilder("resource")
    .where({ organizationId, resourceId: In(resourceIds) })
    .orderBy("resource.resourceId", "ASC");
  const membershipQuery = manager.getRepository(resourcePoolMembershipEntityName)
    .createQueryBuilder("membership")
    .where({
      organizationId,
      resourcePoolId: In(poolIds),
      resourceId: In(resourceIds),
    })
    .orderBy("membership.resourcePoolId", "ASC")
    .addOrderBy("membership.resourceId", "ASC");
  if (locksRows(manager)) {
    poolQuery.setLock("pessimistic_write");
    resourceQuery.setLock("pessimistic_write");
    membershipQuery.setLock("pessimistic_write");
  }
  const pools = await poolQuery.getMany();
  const resources = await resourceQuery.getMany();
  const memberships = await membershipQuery.getMany();
  for (const requirement of poolRequirements) {
    if (!pools.some((pool) => (
      pool.resourcePoolId === requirement.targetId && pool.state === "ACTIVE"
    ))) {
      throw tenantRecordNotFound();
    }
    for (const resourceId of requirement.eligibleResourceIds) {
      if (
        !resources.some((resource) => (
          resource.resourceId === resourceId && resource.state === "ACTIVE"
        ))
        || !memberships.some((membership) => (
          membership.resourcePoolId === requirement.targetId
          && membership.resourceId === resourceId
        ))
      ) {
        throw tenantRecordNotFound();
      }
    }
  }
}

async function requireOffering(
  manager: EntityManager,
  organizationId: string,
  serviceOfferingId: string,
) {
  const query = manager.getRepository(serviceOfferingEntityName)
    .createQueryBuilder("offering")
    .where({ organizationId, serviceOfferingId });
  if (locksRows(manager)) {
    query.setLock("pessimistic_write");
  }
  if (await query.getOne() === null) {
    throw tenantRecordNotFound();
  }
}

export function createTypeOrmResourceRequirementRepository(
  dataSource: DataSource,
): ResourceRequirementRepository {
  if (!dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }
  return Object.freeze<ResourceRequirementRepository>({
    async findByOffering(context, suppliedServiceOfferingId) {
      const organizationId = requireTrustedOrganizationId(context);
      const serviceOfferingId = requireIdentifier(suppliedServiceOfferingId);
      const isolation = dataSource.options.type === "postgres"
          || dataSource.options.type === "mysql"
        ? "REPEATABLE READ"
        : undefined;
      return runInTransaction(
        dataSource,
        (manager) => findConfiguration(
          manager,
          organizationId,
          serviceOfferingId,
        ),
        isolation,
      );
    },
    async replace(context, suppliedPolicy, suppliedRequirements) {
      const organizationId = requireTrustedOrganizationId(context);
      const assignmentPolicy = requireCreatedOfferingAssignmentPolicy(
        suppliedPolicy,
      );
      const requirements = requirementList(suppliedRequirements);
      if (
        assignmentPolicy.organizationId !== organizationId
        || requirements.some((requirement) => (
          requirement.organizationId !== organizationId
          || requirement.serviceOfferingId !== assignmentPolicy.serviceOfferingId
        ))
      ) {
        throw tenantRecordNotFound();
      }
      try {
        return await runInTransaction(dataSource, async (manager) => {
          await requireOffering(
            manager,
            organizationId,
            assignmentPolicy.serviceOfferingId,
          );
          await requireEligiblePoolMembers(
            manager,
            organizationId,
            requirements,
          );
          const requirementRepository = manager.getRepository(
            resourceRequirementEntityName,
          );
          const incomingIds = requirements.map(({ resourceRequirementId }) => (
            resourceRequirementId
          ));
          const identifierQuery = requirementRepository
            .createQueryBuilder("requirement")
            .where({
              organizationId,
              resourceRequirementId: In(incomingIds),
            })
            .orderBy("requirement.resourceRequirementId", "ASC");
          if (locksRows(manager)) {
            identifierQuery.setLock("pessimistic_write");
          }
          const identifierRows = await identifierQuery.getMany() as
            ResourceRequirementRecord[];
          if (identifierRows.some((record) => (
            record.serviceOfferingId !== assignmentPolicy.serviceOfferingId
          ))) {
            throw tenantRecordNotFound();
          }
          const existingQuery = requirementRepository
            .createQueryBuilder("requirement")
            .where({
              organizationId,
              serviceOfferingId: assignmentPolicy.serviceOfferingId,
            })
            .orderBy("requirement.resourceRequirementId", "ASC");
          if (locksRows(manager)) {
            existingQuery.setLock("pessimistic_write");
          }
          const existingRows = await existingQuery.getMany() as
            ResourceRequirementRecord[];
          const existingIds = existingRows.map(({ resourceRequirementId }) => (
            resourceRequirementId
          ));
          if (existingIds.length > 0) {
            await manager.getRepository(resourceRequirementEligibilityEntityName)
              .delete({
                organizationId,
                resourceRequirementId: In(existingIds),
              });
            await requirementRepository.update({
              organizationId,
              serviceOfferingId: assignmentPolicy.serviceOfferingId,
            }, { state: "RETIRED" });
          }
          await manager.getRepository(offeringAssignmentPolicyEntityName).save(
            assignmentPolicy as unknown as ObjectLiteral,
          );
          await requirementRepository.save(
            requirements.map(requirementRecord) as unknown as ObjectLiteral[],
          );
          const eligibilityRecords = requirements.flatMap((requirement) => (
            requirement.eligibleResourceIds.map((resourceId) => ({
              organizationId,
              resourceRequirementId: requirement.resourceRequirementId,
              resourceId,
            } satisfies ResourceRequirementEligibilityRecord))
          ));
          if (eligibilityRecords.length > 0) {
            await manager
              .getRepository(resourceRequirementEligibilityEntityName)
              .insert(eligibilityRecords as unknown as ObjectLiteral[]);
          }
          const result = await findConfiguration(
            manager,
            organizationId,
            assignmentPolicy.serviceOfferingId,
          );
          if (result === null) {
            throw tenantRecordNotFound();
          }
          return result;
        });
      } catch (error) {
        return normalizeForeignKeyFailure(error);
      }
    },
  });
}
