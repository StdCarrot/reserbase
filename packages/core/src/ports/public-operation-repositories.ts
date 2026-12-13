import { types as utilTypes } from "node:util";

import type { AvailabilitySlot } from "../availability/calculate-schedule-availability.js";
import type { BookingSeriesPlan } from "../booking/booking-series.js";
import type { Booking } from "../booking/booking.js";
import type { ResourcePool } from "../catalog/resource-pool.js";
import type { Resource } from "../catalog/resource.js";
import type { ServiceOffering } from "../catalog/service-offering.js";
import type { Service } from "../catalog/service.js";
import type { Occurrence, OccurrenceCapacityState } from "../inventory/occurrence.js";
import type {
  OfferingAssignmentPolicy,
  ResourceRequirement,
} from "../inventory/resource-requirement.js";
import type { ResolvedInheritedPolicy } from "../policy/resolve-policy.js";
import type { Schedule } from "../scheduling/schedule.js";
import type { OrganizationMembership } from "../tenancy/membership.js";
import type {
  Organization,
  PrincipalSystemRoleAssignment,
} from "../tenancy/organization.js";
import type { ScopeNode } from "../tenancy/scope-node.js";
import type { WaitlistEntry } from "../waitlist/waitlist.js";
import type { AuditAppendInput, AuditEntry, AuditTarget } from "./audit-store.js";
import type {
  OperationScope,
  OrganizationOperationScope,
  SystemOperationScope,
} from "./operation-scope.js";
import type {
  ScheduleOwnerReference,
} from "./reservation-repositories.js";
import type {
  LoadPolicyResolutionInput,
  TenantResource,
} from "./tenancy-repositories.js";

export const DEFAULT_PUBLIC_PAGE_SIZE = 50;
export const MAXIMUM_PUBLIC_PAGE_SIZE = 100;
const MAXIMUM_PUBLIC_CURSOR_LENGTH = 2_048;
const OPAQUE_CURSOR = /^[A-Za-z0-9_-]+$/;

export interface PublicCursorQuery {
  readonly cursor: string | null;
  readonly limit: number;
}

export interface PublicPage<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}

function invalid(label: string, reason: string): never {
  throw new TypeError(`${label} ${reason}.`);
}

function snapshotRecord(
  value: unknown,
  label: string,
  allowedKeys: readonly string[],
) {
  if (
    typeof value !== "object"
    || value === null
    || Array.isArray(value)
    || utilTypes.isProxy(value)
  ) {
    return invalid(label, "must be a plain data record");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return invalid(label, "must be a plain data record");
  }
  const allowed = new Set(allowedKeys);
  const snapshot = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowed.has(key)) {
      return invalid(label, "has invalid fields");
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor)) {
      return invalid(label, "must contain data properties only");
    }
    snapshot[key] = descriptor.value;
  }
  return Object.freeze(snapshot);
}

function opaqueCursor(value: unknown): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (
    typeof value !== "string"
    || value.length === 0
    || Array.from(value).length > MAXIMUM_PUBLIC_CURSOR_LENGTH
    || !OPAQUE_CURSOR.test(value)
  ) {
    return invalid(
      "Public cursor",
      `must be an opaque base64url value of at most ${MAXIMUM_PUBLIC_CURSOR_LENGTH} characters`,
    );
  }
  return value;
}

export function createPublicCursorQuery(value: unknown): PublicCursorQuery {
  const snapshot = snapshotRecord(value, "Public cursor query", ["cursor", "limit"]);
  const limit = snapshot.limit === undefined
    ? DEFAULT_PUBLIC_PAGE_SIZE
    : snapshot.limit;
  if (!Number.isSafeInteger(limit) || (limit as number) < 1) {
    return invalid("Public page size", "must be a positive safe integer");
  }
  if ((limit as number) > MAXIMUM_PUBLIC_PAGE_SIZE) {
    return invalid(
      "Public page size",
      `must not exceed ${MAXIMUM_PUBLIC_PAGE_SIZE}`,
    );
  }
  return Object.freeze({
    cursor: opaqueCursor(snapshot.cursor),
    limit: limit as number,
  });
}

function snapshotItems(value: unknown) {
  if (
    typeof value !== "object"
    || value === null
    || !Array.isArray(value)
    || utilTypes.isProxy(value)
  ) {
    return invalid("Public page items", "must be a plain data array");
  }
  const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
  if (
    lengthDescriptor === undefined
    || !("value" in lengthDescriptor)
    || !Number.isSafeInteger(lengthDescriptor.value)
    || lengthDescriptor.value < 0
    || lengthDescriptor.value > MAXIMUM_PUBLIC_PAGE_SIZE
  ) {
    return invalid(
      "Public page items",
      `must contain at most ${MAXIMUM_PUBLIC_PAGE_SIZE} entries`,
    );
  }
  const expected = new Set(["length"]);
  const items: unknown[] = [];
  for (let index = 0; index < lengthDescriptor.value; index += 1) {
    const key = String(index);
    expected.add(key);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor)) {
      return invalid("Public page items", "must be a dense data array");
    }
    items.push(descriptor.value);
  }
  if (Reflect.ownKeys(value).some((key) => (
    typeof key !== "string" || !expected.has(key)
  ))) {
    return invalid("Public page items", "has invalid fields");
  }
  return Object.freeze(items);
}

export function createPublicPage<T>(value: Readonly<{
  items: readonly T[];
  nextCursor: string | null;
}>): PublicPage<T> {
  const snapshot = snapshotRecord(value, "Public page", ["items", "nextCursor"]);
  if (!Object.hasOwn(snapshot, "items") || !Object.hasOwn(snapshot, "nextCursor")) {
    return invalid("Public page", "has invalid fields");
  }
  return Object.freeze({
    items: snapshotItems(snapshot.items) as readonly T[],
    nextCursor: opaqueCursor(snapshot.nextCursor),
  });
}

export interface PublicSystemOrganizationRepository {
  hasSystemAdministrator(principalId: string): Promise<boolean>;
  list(
    scope: SystemOperationScope,
    query: PublicCursorQuery,
  ): Promise<PublicPage<Organization>>;
  findById(
    scope: SystemOperationScope,
    organizationId: string,
  ): Promise<Organization | null>;
}

export type PublicCatalogAuthorizationTarget =
  | Readonly<{
      kind: "REQUEST_PRINCIPAL";
      principalId: string;
    }>
  | Readonly<{
      kind: "RESOURCE" | "SERVICE_OFFERING";
      targetId: string;
    }>;

export type PublicRecordScopeTarget = Readonly<{
  kind: "RESOURCE_POOL" | "SERVICE" | "WAITLIST_ENTRY" | "PAYMENT_INTENT" | "REFUND_INTENT";
  id: string;
}>;

export interface PublicAuthorizationStateRepository {
  hasSystemAdministrator(principalId: string): Promise<boolean>;
  hasActiveOrganization(scope: OrganizationOperationScope): Promise<boolean>;
  findMembership(
    scope: OrganizationOperationScope,
    principalId: string,
  ): Promise<OrganizationMembership | null>;
  containsEveryScope(
    scope: OrganizationOperationScope,
    scopeNodeIds: readonly string[],
  ): Promise<boolean>;
  isEveryScopeWithin(
    scope: OrganizationOperationScope,
    ancestorScopeNodeIds: readonly string[],
    scopeNodeIds: readonly string[],
  ): Promise<boolean>;
  findOccurrenceScope?(
    scope: OrganizationOperationScope,
    occurrenceId: string,
  ): Promise<string | null>;
  findOfferingScope?(
    scope: OrganizationOperationScope,
    serviceOfferingId: string,
  ): Promise<string | null>;
  findBookingAuthorityTarget?(
    scope: OrganizationOperationScope,
    bookingId: string,
  ): Promise<Readonly<{
    scopeNodeId: string;
    resourceIds: readonly string[];
  }> | null>;
  /** Resolves the persisted booking for participant-authorized payment cancellation. */
  findPaymentBookingId?(
    scope: OrganizationOperationScope,
    paymentIntentId: string,
  ): Promise<string | null>;
  findBookingSeriesAuthorityTarget?(
    scope: OrganizationOperationScope,
    bookingSeriesId: string,
    recurrenceId?: string,
  ): Promise<Readonly<{
    scopeNodeIds: readonly string[];
    resourceIds: readonly string[];
  }> | null>;
  findRecordScopeIds?(
    scope: OrganizationOperationScope,
    target: PublicRecordScopeTarget,
  ): Promise<readonly string[] | null>;
  findMembershipById?(
    scope: OrganizationOperationScope,
    membershipId: string,
  ): Promise<OrganizationMembership | null>;
  containsEveryResource(
    scope: OrganizationOperationScope,
    resourceIds: readonly string[],
  ): Promise<boolean>;
  isEveryResourceWithin(
    scope: OrganizationOperationScope,
    ancestorScopeNodeIds: readonly string[],
    resourceIds: readonly string[],
  ): Promise<boolean>;
  isEveryResourceOwnedOrAssignedTo(
    scope: OrganizationOperationScope,
    principalId: string,
    resourceIds: readonly string[],
  ): Promise<boolean>;
  isCatalogTargetOwnedBy(
    scope: OrganizationOperationScope,
    principalId: string,
    target: Exclude<
      PublicCatalogAuthorizationTarget,
      { kind: "REQUEST_PRINCIPAL" }
    >,
  ): Promise<boolean>;
  isBookingOwnedOrParticipatedBy(
    scope: OrganizationOperationScope,
    principalId: string,
    bookingId: string,
  ): Promise<boolean>;
  isBookingSeriesOwnedBy(
    scope: OrganizationOperationScope,
    principalId: string,
    bookingSeriesId: string,
  ): Promise<boolean>;
  isWaitlistEntryOwnedBy(
    scope: OrganizationOperationScope,
    principalId: string,
    waitlistEntryId: string,
  ): Promise<boolean>;
  isOfferingVisible(
    scope: OrganizationOperationScope,
    principalId: string | null,
    serviceOfferingId: string,
  ): Promise<boolean>;
}

export interface PublicCurrentOrganizationRepository {
  findCurrent(scope: OrganizationOperationScope): Promise<Organization | null>;
}

export interface PublicScopeRepository {
  list(
    scope: OrganizationOperationScope,
    query: PublicCursorQuery,
  ): Promise<PublicPage<ScopeNode>>;
  findById(
    scope: OrganizationOperationScope,
    scopeNodeId: string,
  ): Promise<ScopeNode | null>;
  listDescendantIds(
    scope: OrganizationOperationScope,
    ancestorScopeNodeIds: readonly string[],
  ): Promise<readonly string[]>;
}

export interface PublicMembershipRepository {
  list(
    scope: OrganizationOperationScope,
    query: PublicCursorQuery,
  ): Promise<PublicPage<OrganizationMembership>>;
  findById(
    scope: OrganizationOperationScope,
    membershipId: string,
  ): Promise<OrganizationMembership | null>;
  findByPrincipalId(
    scope: OrganizationOperationScope,
    principalId: string,
  ): Promise<OrganizationMembership | null>;
}

export interface PublicCatalogRepository {
  listResources(
    scope: OrganizationOperationScope,
    query: PublicCursorQuery,
  ): Promise<PublicPage<TenantResource>>;
  findResource(
    scope: OrganizationOperationScope,
    resourceId: string,
  ): Promise<TenantResource | null>;
  listResourcePools(
    scope: OrganizationOperationScope,
    query: PublicCursorQuery,
  ): Promise<PublicPage<ResourcePool>>;
  findResourcePool(
    scope: OrganizationOperationScope,
    resourcePoolId: string,
  ): Promise<ResourcePool | null>;
  listServices(
    scope: OrganizationOperationScope,
    query: PublicCursorQuery,
  ): Promise<PublicPage<Service>>;
  findService(
    scope: OrganizationOperationScope,
    serviceId: string,
  ): Promise<Service | null>;
  listServiceOfferings(
    scope: OrganizationOperationScope,
    query: PublicCursorQuery,
  ): Promise<PublicPage<ServiceOffering>>;
  findServiceOffering(
    scope: OrganizationOperationScope,
    serviceOfferingId: string,
  ): Promise<ServiceOffering | null>;
}

export interface PublicPolicyRepository {
  readResolved(
    scope: OrganizationOperationScope,
    input: LoadPolicyResolutionInput,
  ): Promise<ResolvedInheritedPolicy>;
}

export interface PublicScheduleAvailabilityRepository {
  readSchedule(
    scope: OrganizationOperationScope,
    owner: ScheduleOwnerReference,
  ): Promise<Schedule | null>;
  readAvailability(
    scope: OrganizationOperationScope,
    input: Readonly<{
      serviceOfferingId: string;
      startLocalDate: string;
      endLocalDate: string;
      durationMinutes: number;
      displayTimeZone?: string;
    }>,
  ): Promise<readonly AvailabilitySlot[]>;
}

export interface PublicOccurrenceCreateInput {
  readonly occurrenceId: string;
  readonly serviceOfferingId: string;
  readonly scopeNodeId: string;
  readonly startInstant: string;
  readonly endInstant: string;
  readonly timeZone: string;
  readonly capacityState: OccurrenceCapacityState;
  readonly capacity: number | null;
}

export interface PublicOccurrenceUpdateInput {
  readonly serviceOfferingId: string;
  readonly scopeNodeId: string;
  readonly startInstant: string;
  readonly endInstant: string;
  readonly timeZone: string;
  readonly capacityState: OccurrenceCapacityState;
  readonly capacity: number | null;
}

export interface PublicOccurrenceRepository {
  list(
    scope: OrganizationOperationScope,
    query: PublicCursorQuery,
  ): Promise<PublicPage<Occurrence>>;
  findById(
    scope: OrganizationOperationScope,
    occurrenceId: string,
  ): Promise<Occurrence | null>;
  insert(
    scope: OrganizationOperationScope,
    input: PublicOccurrenceCreateInput,
    permissions?: readonly Readonly<{ permissionId: string }>[],
  ): Promise<Occurrence>;
  update(
    scope: OrganizationOperationScope,
    occurrenceId: string,
    input: PublicOccurrenceUpdateInput,
    permissions?: readonly Readonly<{ permissionId: string }>[],
  ): Promise<Occurrence>;
  deactivate(
    scope: OrganizationOperationScope,
    occurrenceId: string,
    permissions?: readonly Readonly<{ permissionId: string }>[],
  ): Promise<Occurrence>;
}

export interface PublicBookingQueryRepository {
  list(
    scope: OrganizationOperationScope,
    query: PublicCursorQuery,
    permissions: Readonly<{ own: boolean; managed: boolean }>,
  ): Promise<PublicPage<Booking>>;
  findById(
    scope: OrganizationOperationScope,
    bookingId: string,
  ): Promise<Booking | null>;
  findSeriesById(
    scope: OrganizationOperationScope,
    bookingSeriesId: string,
  ): Promise<BookingSeriesPlan | null>;
}

export interface PublicWaitlistQueryRepository {
  findById(
    scope: OrganizationOperationScope,
    waitlistEntryId: string,
  ): Promise<WaitlistEntry | null>;
  listManaged(
    scope: OrganizationOperationScope,
    query: PublicCursorQuery,
  ): Promise<PublicPage<WaitlistEntry>>;
}

export interface SystemAuditEntry {
  readonly auditEntryId: string;
  readonly actorPrincipalId: string;
  readonly requestId: string;
  readonly action: string;
  readonly target: AuditTarget;
  readonly changeSummary: Readonly<Record<string, unknown>>;
  readonly timestamp: string;
}

export interface SystemAuditStore {
  append(
    scope: SystemOperationScope,
    input: AuditAppendInput,
  ): Promise<SystemAuditEntry>;
}

export interface PublicAuditQueryRepository {
  list(
    scope: OperationScope,
    query: PublicCursorQuery,
  ): Promise<PublicPage<AuditEntry | SystemAuditEntry>>;
  findById(
    scope: OperationScope,
    auditEntryId: string,
  ): Promise<AuditEntry | SystemAuditEntry | null>;
}

export interface BookingCommandSourceInput {
  readonly serviceOfferingId: string;
  readonly occurrenceId: string | null;
  readonly requestedResourceIds: readonly string[];
}

export interface BookingCommandResourceSchedule {
  readonly resourceId: string;
  readonly schedule: Schedule;
}

export interface BookingCommandSourceSnapshot {
  readonly offering: ServiceOffering;
  readonly resolvedPolicies: readonly ResolvedInheritedPolicy[];
  readonly offeringSchedule: Schedule | null;
  readonly occurrence: Occurrence | null;
  readonly assignmentPolicy: OfferingAssignmentPolicy | null;
  readonly resourceRequirements: readonly ResourceRequirement[];
  readonly eligibleResources: readonly Resource[];
  readonly resourceSchedules: readonly BookingCommandResourceSchedule[];
  readonly databaseTime: string;
}

export interface BookingCommandSourceRepository {
  load(
    scope: OrganizationOperationScope,
    input: BookingCommandSourceInput,
    access?: "existing-booking",
  ): Promise<BookingCommandSourceSnapshot>;
}

export interface PublicOperationRepositories {
  readonly systemOrganizations: PublicSystemOrganizationRepository;
  readonly currentOrganization: PublicCurrentOrganizationRepository;
  readonly scopes: PublicScopeRepository;
  readonly memberships: PublicMembershipRepository;
  readonly catalog: PublicCatalogRepository;
  readonly policies: PublicPolicyRepository;
  readonly schedules: PublicScheduleAvailabilityRepository;
  readonly occurrences: PublicOccurrenceRepository;
  readonly bookings: PublicBookingQueryRepository;
  readonly waitlist: PublicWaitlistQueryRepository;
  readonly audit: PublicAuditQueryRepository;
  readonly bookingCommandSource: BookingCommandSourceRepository;
}

export type PublicSystemRole = PrincipalSystemRoleAssignment;
