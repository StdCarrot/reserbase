import type {
  CurrentOrganizationRepository,
  OrganizationMembershipRepository,
  PolicyAssignmentRepository,
  ResourcePoolRepository,
  ResourceRepository,
  ScopeHierarchyRepository,
  ScopeRepository,
  ServiceOfferingRepository,
  ServiceRepository,
  SystemOrganizationRepository,
} from "@reserbase/core";
import type { DataSource } from "typeorm";

import { createMembershipRepository } from "./membership-repository.js";
import {
  createCurrentOrganizationRepository,
  createSystemOrganizationRepository,
} from "./organization-repository.js";
import { createPolicyAssignmentRepository } from "./policy-assignment-repository.js";
import { createResourcePoolRepository } from "./resource-pool-repository.js";
import { createResourceRepository } from "./resource-repository.js";
import { createScopeRepository } from "./scope-repository.js";
import { createScopeHierarchyRepository } from "./scope-hierarchy-repository.js";
import { createServiceOfferingRepository } from "./service-offering-repository.js";
import { createServiceRepository } from "./service-repository.js";

export interface TypeOrmTenancyRepositories {
  readonly dataSource: DataSource;
  readonly systemOrganizations: SystemOrganizationRepository;
  readonly currentOrganization: CurrentOrganizationRepository;
  readonly scopes: ScopeRepository;
  readonly scopeHierarchy: ScopeHierarchyRepository;
  readonly memberships: OrganizationMembershipRepository;
  readonly resources: ResourceRepository;
  readonly resourcePools: ResourcePoolRepository;
  readonly services: ServiceRepository;
  readonly serviceOfferings: ServiceOfferingRepository;
  readonly policyAssignments: PolicyAssignmentRepository;
}

export function createTypeOrmTenancyRepositories(
  dataSource: DataSource,
): TypeOrmTenancyRepositories {
  if (!dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }

  return Object.freeze({
    dataSource,
    systemOrganizations: createSystemOrganizationRepository(dataSource),
    currentOrganization: createCurrentOrganizationRepository(dataSource),
    scopes: createScopeRepository(dataSource),
    scopeHierarchy: createScopeHierarchyRepository(dataSource),
    memberships: createMembershipRepository(dataSource),
    resources: createResourceRepository(dataSource),
    resourcePools: createResourcePoolRepository(dataSource),
    services: createServiceRepository(dataSource),
    serviceOfferings: createServiceOfferingRepository(dataSource),
    policyAssignments: createPolicyAssignmentRepository(dataSource),
  });
}
