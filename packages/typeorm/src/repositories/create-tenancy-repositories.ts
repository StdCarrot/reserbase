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
import type { DataSource, EntityManager } from "typeorm";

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

function lazyRepository<T>(initialize: () => T): () => T {
  let repository: T | undefined;
  return () => {
    repository ??= initialize();
    return repository;
  };
}

export function createTypeOrmTenancyRepositories(
  dataSource: DataSource,
  manager?: EntityManager,
): TypeOrmTenancyRepositories {
  if (!dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }

  const systemOrganizations = lazyRepository(() => (
    createSystemOrganizationRepository(dataSource, manager)
  ));
  const currentOrganization = lazyRepository(() => (
    createCurrentOrganizationRepository(dataSource, manager)
  ));
  const scopes = lazyRepository(() => createScopeRepository(dataSource, manager));
  const scopeHierarchy = lazyRepository(() => (
    createScopeHierarchyRepository(dataSource, manager)
  ));
  const memberships = lazyRepository(() => (
    createMembershipRepository(dataSource, manager)
  ));
  const resources = lazyRepository(() => createResourceRepository(dataSource, manager));
  const resourcePools = lazyRepository(() => (
    createResourcePoolRepository(dataSource, manager)
  ));
  const services = lazyRepository(() => createServiceRepository(dataSource, manager));
  const serviceOfferings = lazyRepository(() => (
    createServiceOfferingRepository(dataSource, manager)
  ));
  const policyAssignments = lazyRepository(() => (
    createPolicyAssignmentRepository(dataSource, manager)
  ));

  return Object.freeze<TypeOrmTenancyRepositories>({
    dataSource,
    get systemOrganizations() { return systemOrganizations(); },
    get currentOrganization() { return currentOrganization(); },
    get scopes() { return scopes(); },
    get scopeHierarchy() { return scopeHierarchy(); },
    get memberships() { return memberships(); },
    get resources() { return resources(); },
    get resourcePools() { return resourcePools(); },
    get services() { return services(); },
    get serviceOfferings() { return serviceOfferings(); },
    get policyAssignments() { return policyAssignments(); },
  });
}
