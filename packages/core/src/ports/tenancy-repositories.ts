import type {
  ResourcePool,
  ResourcePoolState,
} from "../catalog/resource-pool.js";
import type {
  CatalogOwnership,
  Resource,
  ResourceCapacity,
  ResourceState,
} from "../catalog/resource.js";
import type {
  InventoryMode,
  ServiceOffering,
  ServiceOfferingState,
  ServiceOfferingVisibility,
} from "../catalog/service-offering.js";
import type { JsonCompatibleValue } from "../policy/inherited-value.js";
import type { Service, ServiceState } from "../catalog/service.js";
import type {
  PolicyAssignment,
  PolicyOwnerReference,
} from "../policy/inherited-value.js";
import type { ResolveInheritedPolicyInput } from "../policy/resolve-policy.js";
import type {
  OrganizationMembership,
  OrganizationMembershipState,
  OrganizationRole,
} from "../tenancy/membership.js";
import type {
  Organization,
  OrganizationState,
} from "../tenancy/organization.js";
import type {
  ScopeNode,
  ScopeNodeKind,
  ScopeNodeState,
} from "../tenancy/scope-node.js";
import type { TrustedOrganizationContext } from "./organization-context.js";

export interface CreateOrganizationInput {
  readonly organizationId: string;
  readonly displayName: string;
  readonly state: OrganizationState;
}

export interface UpdateOrganizationInput {
  readonly displayName: string;
}

export interface SystemOrganizationRepository {
  findById(organizationId: string): Promise<Organization | null>;
  insert(input: CreateOrganizationInput): Promise<Organization>;
  update(
    organizationId: string,
    input: UpdateOrganizationInput,
  ): Promise<Organization>;
  deactivate(organizationId: string): Promise<Organization>;
}

export interface CurrentOrganizationRepository {
  findCurrent(context: TrustedOrganizationContext): Promise<Organization | null>;
  updateCurrent(
    context: TrustedOrganizationContext,
    input: UpdateOrganizationInput,
  ): Promise<Organization>;
}

export interface TenantMutableRecordRepository<TRecord, TCreate, TUpdate> {
  findById(
    context: TrustedOrganizationContext,
    id: string,
  ): Promise<TRecord | null>;
  insert(
    context: TrustedOrganizationContext,
    input: TCreate,
  ): Promise<TRecord>;
  update(
    context: TrustedOrganizationContext,
    id: string,
    input: TUpdate,
  ): Promise<TRecord>;
  deactivate(
    context: TrustedOrganizationContext,
    id: string,
  ): Promise<TRecord>;
}

export interface ScopeRepository {
  findById(
    context: TrustedOrganizationContext,
    id: string,
  ): Promise<ScopeNode | null>;
  updateDetails(
    context: TrustedOrganizationContext,
    id: string,
    input: Readonly<{
      displayName?: string;
      state?: ScopeNodeState;
    }>,
  ): Promise<ScopeNode>;
}

export interface CreateScopeInput {
  readonly scopeNodeId: string;
  readonly kind: ScopeNodeKind;
  readonly displayName: string;
  readonly state: ScopeNodeState;
  readonly parentScopeNodeId: string | null;
}

export interface ScopeHierarchyRepository {
  createScope(
    context: TrustedOrganizationContext,
    input: CreateScopeInput,
    authorize?: boolean,
  ): Promise<ScopeNode>;
  moveScope(
    context: TrustedOrganizationContext,
    scopeNodeId: string,
    newParentScopeNodeId: string | null,
    authorize?: boolean,
  ): Promise<ScopeNode>;
  managerCanManageScope(
    context: TrustedOrganizationContext,
    scopeNodeId: string,
  ): Promise<boolean>;
}

export interface CreateOrganizationMembershipInput {
  readonly membershipId: string;
  readonly principalId: string;
  readonly roles: readonly OrganizationRole[];
  readonly assignedScopeNodeIds: readonly string[];
  readonly permissionIds: readonly string[];
  readonly state: OrganizationMembershipState;
}

export interface UpdateOrganizationMembershipInput {
  readonly roles: readonly OrganizationRole[];
  readonly assignedScopeNodeIds: readonly string[];
  readonly permissionIds: readonly string[];
}

export interface OrganizationMembershipRepository extends TenantMutableRecordRepository<
  OrganizationMembership,
  CreateOrganizationMembershipInput,
  UpdateOrganizationMembershipInput
> {
  insert(context: TrustedOrganizationContext, input: CreateOrganizationMembershipInput, authorize?: boolean): Promise<OrganizationMembership>;
  update(context: TrustedOrganizationContext, id: string, input: UpdateOrganizationMembershipInput, authorize?: boolean): Promise<OrganizationMembership>;
  deactivate(context: TrustedOrganizationContext, id: string, authorize?: boolean): Promise<OrganizationMembership>;
}

export interface TenantResource extends Resource {
  readonly additionalScopeNodeIds: readonly string[];
}

export interface CreateResourceInput {
  readonly resourceId: string;
  readonly primaryScopeNodeId: string;
  readonly additionalScopeNodeIds: readonly string[];
  readonly displayName: string;
  readonly capacity: ResourceCapacity;
  readonly ownership: CatalogOwnership;
  readonly state: ResourceState;
}

export interface UpdateResourceInput {
  readonly primaryScopeNodeId: string;
  readonly additionalScopeNodeIds: readonly string[];
  readonly displayName: string;
  readonly capacity: ResourceCapacity;
  readonly ownership: CatalogOwnership;
}

export interface ResourceRepository extends TenantMutableRecordRepository<
  TenantResource,
  CreateResourceInput,
  UpdateResourceInput
> {}

export interface TenantResourcePool extends ResourcePool {
  readonly resourceIds: readonly string[];
}

export interface CreateResourcePoolInput {
  readonly resourcePoolId: string;
  readonly displayName: string;
  readonly resourceIds: readonly string[];
  readonly state: ResourcePoolState;
}

export interface UpdateResourcePoolInput {
  readonly displayName: string;
  readonly resourceIds: readonly string[];
}

export interface ResourcePoolRepository extends TenantMutableRecordRepository<
  TenantResourcePool,
  CreateResourcePoolInput,
  UpdateResourcePoolInput
> {}

export interface CreateServiceInput {
  readonly serviceId: string;
  readonly displayName: string;
  readonly state: ServiceState;
}

export interface UpdateServiceInput {
  readonly displayName: string;
}

export interface ServiceRepository extends TenantMutableRecordRepository<
  Service,
  CreateServiceInput,
  UpdateServiceInput
> {}

export interface CreateServiceOfferingInput {
  readonly serviceOfferingId: string;
  readonly serviceId: string;
  readonly scopeNodeId: string;
  readonly displayName: string;
  readonly inventoryMode: InventoryMode;
  readonly ownership: CatalogOwnership;
  readonly visibility: ServiceOfferingVisibility;
  readonly priceDefinition: JsonCompatibleValue;
  readonly state: ServiceOfferingState;
}

export interface UpdateServiceOfferingInput {
  readonly serviceId: string;
  readonly scopeNodeId: string;
  readonly displayName: string;
  readonly inventoryMode: InventoryMode;
  readonly ownership: CatalogOwnership;
  readonly visibility: ServiceOfferingVisibility;
  readonly priceDefinition: JsonCompatibleValue;
}

export interface ServiceOfferingRepository extends TenantMutableRecordRepository<
  ServiceOffering,
  CreateServiceOfferingInput,
  UpdateServiceOfferingInput
> {}

export interface PolicyResolutionLocalOwner {
  readonly kind: "RESOURCE" | "OFFERING";
  readonly ownerId: string;
}

export interface LoadPolicyResolutionInput {
  readonly policyKey: string;
  readonly scopeNodeId?: string;
  readonly localOwner?: PolicyResolutionLocalOwner;
}

export interface PolicyAssignmentRepository {
  find(
    context: TrustedOrganizationContext,
    owner: PolicyOwnerReference,
    policyKey: string,
  ): Promise<PolicyAssignment | null>;
  put(
    context: TrustedOrganizationContext,
    assignment: PolicyAssignment,
  ): Promise<PolicyAssignment>;
  remove(
    context: TrustedOrganizationContext,
    owner: PolicyOwnerReference,
    policyKey: string,
  ): Promise<void>;
  loadResolutionInput(
    context: TrustedOrganizationContext,
    input: LoadPolicyResolutionInput,
    audienceOfferingId?: string,
  ): Promise<ResolveInheritedPolicyInput>;
}
