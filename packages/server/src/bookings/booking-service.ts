import { createHash, randomUUID } from "node:crypto";

import {
  StableError,
  approveBooking,
  bookingHoldConfirmationConflict,
  cancelBooking,
  changeBookingPartySize,
  completeBooking,
  confirmBookingHold,
  createApplicationResult,
  createAuditAppendInput,
  createBookingLifecyclePolicySnapshot,
  createIdempotencyClaimInput,
  createInheritedValue,
  createInventoryAllocationInputs,
  createOrganizationOperationScope,
  requireIdentifier,
  requireTrustedOrganizationId,
  rejectBooking,
  rescheduleBooking,
  resourceAssignmentConflict,
  satisfyBookingRequirement,
  findScheduleAvailabilitySlot,
  startBooking,
  markBookingNoShow,
  type Booking,
  type BookingCommandSourceSnapshot,
  type BookingStartInput,
  type InventoryAllocationInput,
  type JsonCompatibleValue,
  type ResolvedInheritedPolicy,
  type StoredIdempotencyOutcome,
  type TrustedOrganizationContext,
} from "@reserbase/core";
import {
  createTypeOrmAuditRepository,
  createTypeOrmBookingCommandSourceRepository,
  createTypeOrmBookingTransitionRepository,
  expireFixedOccurrenceHoldsInTransaction,
  expireFixedPartyGrowthHoldsInTransaction,
  createTypeOrmIdempotencyRepository,
  createTypeOrmOutboxRepository,
  hasLiveOperationPermission,
  readDatabaseTime,
  retryInventoryTransaction,
  runTypeOrmBookingTransitionTransaction,
  waitlistEntryIdForBooking,
  type InventoryRetryOptions,
  type TypeOrmBookingTransitionRepository,
} from "@reserbase/typeorm";
import type { DataSource, EntityManager } from "typeorm";

import { createAuditService, type AuditService } from "../audit/audit-service.js";
import { createIdempotencyService } from "../idempotency/idempotency-service.js";
import {
  projectCalDavBookingInTransaction,
  rejectRetiredCalDavReplay,
} from "../caldav/calendar-booking-transaction.js";
import { projectBookingSeriesCalendar } from "../caldav/calendar-series-projection.js";
import { appendRejectedBookingRefund } from "../payments/payment-service.js";
import {
  appendBookingInventoryReleaseRequests,
} from "../waitlist/promotion-outbox.js";
import {
  createPublicBookingApproveCommand,
  createPublicBookingAssignCommand,
  createPublicBookingCancelCommand,
  createPublicBookingCompleteCommand,
  createPublicBookingConfirmHoldCommand,
  createPublicBookingCreateCommand,
  createPublicBookingNoShowCommand,
  createPublicBookingPartySizeCommand,
  createPublicBookingReassignCommand,
  createPublicBookingRejectCommand,
  createPublicBookingRescheduleCommand,
  type PublicBookingApproveCommand,
  type PublicBookingAssignCommand,
  type PublicBookingCancelCommand,
  type PublicBookingConfirmHoldCommand,
  type PublicBookingCreateCommand,
  type PublicBookingPartySizeCommand,
  type PublicBookingReassignCommand,
  type PublicBookingRejectCommand,
  type PublicBookingRescheduleCommand,
  type PublicBookingTerminalCommand,
  type PublicResourceSelection,
} from "../operations/commands/booking-command.js";
import { reclaimFixedBookingHolds } from "./fixed-hold-reclamation.js";

type MutationIdentity = Readonly<{
  auditEntryId: string;
  bookingId: string;
  idempotencyKey: string | null;
}>;

function snapshotAllocations(allocations: readonly InventoryAllocationInput[]) {
  return createInheritedValue({ state: "VALUE", value: allocations }).value;
}

export interface BookingCreateInput {
  readonly auditEntryId: string;
  readonly booking: BookingStartInput;
  readonly idempotencyKey: string;
}

export interface BookingApproveInput extends MutationIdentity {
  readonly approvedInstant: string;
  readonly replacementAllocations?: readonly InventoryAllocationInput[];
  readonly requirementId: string;
}

export interface BookingAssignInput extends MutationIdentity {
  readonly assignedInstant: string;
  readonly replacementAllocations: readonly InventoryAllocationInput[];
  readonly requirementId: string;
}

export interface BookingReassignInput extends MutationIdentity {
  readonly reassignedInstant: string;
  readonly replacementAllocations: readonly InventoryAllocationInput[];
}

export interface BookingRescheduleServiceInput extends MutationIdentity {
  readonly allocations: readonly InventoryAllocationInput[];
  readonly endInstant: string;
  readonly rescheduledInstant: string;
  readonly startInstant: string;
  readonly timeZone: string;
}

export interface BookingPartySizeServiceInput extends MutationIdentity {
  readonly allocations: readonly InventoryAllocationInput[];
  readonly changedInstant: string;
  readonly partySize: number;
}

export interface BookingCancelInput extends MutationIdentity {
  readonly cancelledInstant: string;
  readonly reason: string | null;
}

export interface BookingRejectInput extends MutationIdentity {
  readonly rejectedInstant: string;
}

export interface BookingCompleteInput extends MutationIdentity {
  readonly completedInstant: string;
}

export interface BookingNoShowInput extends MutationIdentity {
  readonly noShowInstant: string;
}

/** Host preparation runs within the booking transaction and before inventory changes. */
export type PublicBookingCreationPreparation = (input: Readonly<{
  context: TrustedOrganizationContext;
  manager: EntityManager;
  offering: BookingCommandSourceSnapshot["offering"];
  /** Each member receives the command's extension data. */
  series?: Readonly<{ memberCount: number; replacesBookingId?: string }>;
  extensionData: PublicBookingCreateCommand["extensionData"];
}>) => Promise<Readonly<{
  externalIdentifiers: Readonly<Record<string, string>>;
  persist(bookingId: string): Promise<void>;
}> | undefined>;

export interface BookingService {
  create(
    context: TrustedOrganizationContext,
    input: BookingCreateInput,
  ): Promise<StoredIdempotencyOutcome>;
  createPublic(
    context: TrustedOrganizationContext,
    input: PublicBookingCreateCommand,
  ): Promise<StoredIdempotencyOutcome>;
  approvePublic(context: TrustedOrganizationContext, input: PublicBookingApproveCommand): Promise<StoredIdempotencyOutcome>;
  rejectPublic(context: TrustedOrganizationContext, input: PublicBookingRejectCommand): Promise<StoredIdempotencyOutcome>;
  assignPublic(context: TrustedOrganizationContext, input: PublicBookingAssignCommand): Promise<StoredIdempotencyOutcome>;
  reassignPublic(context: TrustedOrganizationContext, input: PublicBookingReassignCommand): Promise<StoredIdempotencyOutcome>;
  reschedulePublic(context: TrustedOrganizationContext, input: PublicBookingRescheduleCommand): Promise<StoredIdempotencyOutcome>;
  changePartySizePublic(context: TrustedOrganizationContext, input: PublicBookingPartySizeCommand): Promise<StoredIdempotencyOutcome>;
  cancelPublic(context: TrustedOrganizationContext, input: PublicBookingCancelCommand): Promise<StoredIdempotencyOutcome>;
  confirmHoldPublic(context: TrustedOrganizationContext, input: PublicBookingConfirmHoldCommand): Promise<StoredIdempotencyOutcome>;
  completePublic(context: TrustedOrganizationContext, input: PublicBookingTerminalCommand): Promise<StoredIdempotencyOutcome>;
  markNoShowPublic(context: TrustedOrganizationContext, input: PublicBookingTerminalCommand): Promise<StoredIdempotencyOutcome>;
  approve(
    context: TrustedOrganizationContext,
    input: BookingApproveInput,
  ): Promise<StoredIdempotencyOutcome>;
  assign(
    context: TrustedOrganizationContext,
    input: BookingAssignInput,
  ): Promise<StoredIdempotencyOutcome>;
  reassign(
    context: TrustedOrganizationContext,
    input: BookingReassignInput,
  ): Promise<StoredIdempotencyOutcome>;
  reschedule(
    context: TrustedOrganizationContext,
    input: BookingRescheduleServiceInput,
  ): Promise<StoredIdempotencyOutcome>;
  changePartySize(
    context: TrustedOrganizationContext,
    input: BookingPartySizeServiceInput,
  ): Promise<StoredIdempotencyOutcome>;
  cancel(
    context: TrustedOrganizationContext,
    input: BookingCancelInput,
  ): Promise<StoredIdempotencyOutcome>;
  reject(
    context: TrustedOrganizationContext,
    input: BookingRejectInput,
  ): Promise<StoredIdempotencyOutcome>;
  complete(
    context: TrustedOrganizationContext,
    input: BookingCompleteInput,
  ): Promise<StoredIdempotencyOutcome>;
  markNoShow(
    context: TrustedOrganizationContext,
    input: BookingNoShowInput,
  ): Promise<StoredIdempotencyOutcome>;
}

export type BookingTransactionProbe = (
  input: Readonly<{ attempt: number; phase: "BEFORE_COMMIT" }>,
) => Promise<void>;

function tenantRecordNotFound(): StableError {
  return new StableError(
    "TENANT_RECORD_NOT_FOUND",
    "The requested record was not found.",
  );
}

function authenticatedPrincipalId(context: TrustedOrganizationContext) {
  requireTrustedOrganizationId(context);
  if (context.principal.kind !== "principal") {
    throw tenantRecordNotFound();
  }
  return requireIdentifier(context.principal.principalId);
}

function resourceIds(allocations: readonly InventoryAllocationInput[]) {
  return Object.freeze([...new Set(allocations.flatMap((allocation) => (
    allocation.targetKind === "RESOURCE" ? [allocation.targetId] : []
  )))]);
}

async function requireParticipantOrManager(
  repository: TypeOrmBookingTransitionRepository,
  context: TrustedOrganizationContext,
  booking: Booking,
  affectedResourceIds: readonly string[] = [],
) {
  const principalId = authenticatedPrincipalId(context);
  if (
    booking.createdByPrincipalId === principalId
    || booking.participantIds.includes(principalId)
  ) {
    return "PARTICIPANT" as const;
  }
  await repository.requireManagementAuthority(
    context,
    booking,
    affectedResourceIds,
  );
  return "MANAGEMENT" as const;
}

function outcome(booking: Booking, creating: boolean) {
  return createApplicationResult({
    category: creating ? "CREATED" : "VALUE",
    payload: Object.freeze({
      allocationIds: Object.freeze(booking.allocations.map(
        ({ bookingAllocationId }) => bookingAllocationId,
      )),
      bookingId: booking.bookingId,
      endInstant: booking.endInstant,
      partySize: booking.partySize,
      startInstant: booking.startInstant,
      status: booking.status,
    }),
  } satisfies StoredIdempotencyOutcome);
}

function digestIdentifiers(values: readonly string[]) {
  return createHash("sha256").update(JSON.stringify([...values].sort()), "utf8").digest("hex");
}

async function previousAllocationAuditSummary(
  audit: AuditService,
  context: TrustedOrganizationContext,
  sourceAuditEntryId: string,
  previous: Booking | null,
  booking: Booking,
) {
  if (previous === null || JSON.stringify(previous.allocations) === JSON.stringify(booking.allocations)) return {};
  const previousAllocations = previous.allocations.map((allocation) => ({ ...allocation }));
  // Each allocation uses nine JSON nodes, and the main audit can include 64 resulting IDs.
  const inlineAllocationLimit = 20;
  if (previousAllocations.length <= inlineAllocationLimit) return { previousAllocations };

  const allocationsPerEntry = 24;
  const previousAllocationAuditEntryIds: string[] = [];
  for (let start = 0; start < previousAllocations.length; start += allocationsPerEntry) {
    const auditEntryId = createHash("sha256")
      .update(JSON.stringify(["booking.allocation.history", sourceAuditEntryId, start]))
      .digest("hex");
    await audit.append(context, {
      auditEntryId,
      action: "booking.allocation.history",
      target: { type: "booking", id: booking.bookingId },
      changeSummary: {
        sourceAuditEntryId,
        previousAllocations: previousAllocations.slice(start, start + allocationsPerEntry),
      },
    });
    previousAllocationAuditEntryIds.push(auditEntryId);
  }
  return { previousAllocationAuditEntryIds };
}

type MutationPlan = Readonly<{
  action: string;
  auditEntryId: string;
  bookingId: string;
  idempotencyKey: string | null;
  operation: string;
  requestValue: unknown;
  authorizeReplay?(repository: TypeOrmBookingTransitionRepository, manager: EntityManager): Promise<unknown>;
  run(
    repository: TypeOrmBookingTransitionRepository,
    manager: EntityManager,
  ): Promise<Booking>;
}>;

function resolvedPolicyValue(
  policies: readonly ResolvedInheritedPolicy[],
  policyKey: string,
): JsonCompatibleValue | undefined {
  const policy = policies.find((candidate) => candidate.policyKey === policyKey);
  return policy?.state === "VALUE" ? policy.value : undefined;
}

function policyRequirementId(
  policies: readonly ResolvedInheritedPolicy[],
  policyKey: string,
): string | null {
  const value = resolvedPolicyValue(policies, policyKey);
  if (value === true) return policyKey;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Readonly<Record<string, JsonCompatibleValue>>;
  if (record.required !== true) return null;
  return record.requirementId === undefined
    ? policyKey
    : requireIdentifier(record.requirementId);
}

function approvalRule(policies: readonly ResolvedInheritedPolicy[]): "MANAGER" | "EMPLOYEE" {
  const value = resolvedPolicyValue(policies, "approval");
  const rule = typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, JsonCompatibleValue>>).rule
    : undefined;
  if (rule === undefined || rule === "MANAGER") return "MANAGER";
  if (rule === "EMPLOYEE") return "EMPLOYEE";
  throw new StableError("REQUEST_VALIDATION_FAILED", "The configured approval rule is invalid.");
}

function nonnegativePolicyMinutes(
  policies: readonly ResolvedInheritedPolicy[],
  policyKey: string,
): number | null {
  const value = resolvedPolicyValue(policies, policyKey);
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new TypeError(`${policyKey} policy must be nonnegative minutes.`);
  }
  return value as number;
}

function paymentTiming(
  policies: readonly ResolvedInheritedPolicy[],
): "BEFORE_APPROVAL" | "AFTER_APPROVAL" | null {
  const value = resolvedPolicyValue(policies, "payment");
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Readonly<Record<string, JsonCompatibleValue>>;
  if (record.timing === "BEFORE_APPROVAL" || record.timing === "AFTER_APPROVAL") {
    return record.timing;
  }
  return null;
}

function refundPolicySnapshot(policies: readonly ResolvedInheritedPolicy[]) {
  const value = resolvedPolicyValue(policies, "refundPolicy");
  if (value === undefined) return undefined;
  const mode = typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, JsonCompatibleValue>>).mode
    : undefined;
  if (mode === "FULL") return { mode: "FULL_ONLY" };
  if (mode === "NONE" || mode === "FULL_ONLY" || mode === "FULL_OR_PARTIAL") return { mode };
  throw new StableError("REQUEST_VALIDATION_FAILED", "The configured refund policy is invalid.");
}

function allocationInputs(
  source: BookingCommandSourceSnapshot,
  selections: readonly PublicResourceSelection[],
  startInstant: string,
  endInstant: string,
  timeZone: string,
) {
  const assignmentPolicy = source.assignmentPolicy?.assignmentPolicy;
  const requirements = source.resourceRequirements;
  if (requirements.length === 0 || assignmentPolicy === "MANUAL_ASSIGNMENT") {
    if (selections.length > 0) {
      throw resourceAssignmentConflict();
    }
    return createInventoryAllocationInputs([]);
  }
  const requirementIds = new Set(requirements.map(({ resourceRequirementId }) => (
    resourceRequirementId
  )));
  if (
    assignmentPolicy === undefined
    || selections.some(({ requirementId }) => !requirementIds.has(requirementId))
  ) {
    throw resourceAssignmentConflict();
  }

  return createInventoryAllocationInputs(requirements.flatMap((requirement) => {
    const matching = selections.filter(({ requirementId }) => (
      requirementId === requirement.resourceRequirementId
    ));
    const selectedResourceIds = matching.flatMap(({ targetKind, targetId }) => (
      targetKind === "RESOURCE" ? [targetId] : []
    ));
    const deferred = assignmentPolicy === "ASSIGN_AT_APPROVAL";
    const pool = requirement.targetKind === "RESOURCE_POOL";
    const eligibleResourceIds = pool ? requirement.eligibleResourceIds : [requirement.targetId];
    if (
      matching.some(({ targetKind, targetId }) => (
        targetKind === "RESOURCE_POOL" && (!pool || targetId !== requirement.targetId)
      ))
      || (deferred && !pool)
      || (selectedResourceIds.length > 0 && (
        deferred
        || !requirement.customerSelectionAllowed
        || selectedResourceIds.length !== requirement.resourceCount
        || selectedResourceIds.some((targetId) => !eligibleResourceIds.includes(targetId))
      ))
    ) {
      throw resourceAssignmentConflict();
    }

    const targets = selectedResourceIds.length > 0 ? selectedResourceIds : Array.from(
      { length: deferred ? 1 : requirement.resourceCount },
      () => requirement.targetId,
    );
    return targets.map((targetId) => ({
      bookingAllocationId: randomUUID(),
      resourceRequirementId: requirement.resourceRequirementId,
      targetKind: selectedResourceIds.length > 0 ? "RESOURCE" as const : requirement.targetKind,
      targetId,
      quantity: deferred ? requirement.deferredPoolCapacity as number : requirement.capacityUnitsPerResource,
      allocationStartInstant: startInstant,
      allocationEndInstant: endInstant,
      timeZone,
    }));
  }));
}

export function requireExpectedOccurrenceInterval(
  requestedTime: PublicBookingCreateCommand["requestedTime"],
  source: BookingCommandSourceSnapshot,
) {
  if (requestedTime.kind !== "FIXED_OCCURRENCE" || requestedTime.expectedInterval === undefined) {
    return;
  }
  const { startInstant, endInstant } = requestedTime.expectedInterval;
  if (source.occurrence?.startInstant !== startInstant || source.occurrence.endInstant !== endInstant) {
    throw new StableError("OCCURRENCE_INTERVAL_CONFLICT", "The published occurrence interval changed.");
  }
}

export function requirePublicOfferingSchedule(
  source: BookingCommandSourceSnapshot,
  startInstant: string,
  endInstant: string,
) {
  if (source.offering.inventoryMode !== "ON_DEMAND") return;
  const schedule = source.offeringSchedule;
  if (schedule !== null && findScheduleAvailabilitySlot({
    schedule, startInstant, endInstant, nowInstant: source.databaseTime,
  }) !== null) return;
  throw new StableError("SCHEDULE_NOT_AVAILABLE", "The requested time is outside the offering schedule.");
}

export function preparePublicBookingStartInput(
  context: TrustedOrganizationContext,
  command: PublicBookingCreateCommand,
  source: BookingCommandSourceSnapshot,
  bookingId: string,
): BookingStartInput {
  const principalId = authenticatedPrincipalId(context);
  const requested = command.requestedTime;
  requireExpectedOccurrenceInterval(requested, source);
  const occurrence = requested.kind === "FIXED_OCCURRENCE"
    ? source.occurrence
    : null;
  if (
    (requested.kind === "FIXED_OCCURRENCE"
      && (
        source.offering.inventoryMode !== "FIXED_OCCURRENCE"
        || occurrence === null
        || occurrence.occurrenceId !== requested.occurrenceId
      ))
    || (requested.kind === "ON_DEMAND"
      && (
        source.offering.inventoryMode !== "ON_DEMAND"
        || source.occurrence !== null
      ))
  ) {
    throw tenantRecordNotFound();
  }
  const startInstant = occurrence?.startInstant
    ?? (requested.kind === "ON_DEMAND" ? requested.startInstant : "");
  const endInstant = occurrence?.endInstant
    ?? (requested.kind === "ON_DEMAND" ? requested.endInstant : "");
  requirePublicOfferingSchedule(source, startInstant, endInstant);
  const timeZone = occurrence?.timeZone
    ?? (requested.kind === "ON_DEMAND" ? requested.timeZone : "");
  const approvalRequirementId = policyRequirementId(
    source.resolvedPolicies,
    "approval",
  );
  const paymentRequirementId = policyRequirementId(
    source.resolvedPolicies,
    "payment",
  );
  const assignmentRequirementIds = source.resourceRequirements.map(
    ({ resourceRequirementId }) => resourceRequirementId,
  );
  const holdMinutes = nonnegativePolicyMinutes(
    source.resolvedPolicies,
    "holdMinutes",
  );
  const refundPolicy = refundPolicySnapshot(source.resolvedPolicies);
  return Object.freeze({
    organizationId: source.offering.organizationId,
    bookingId,
    serviceOfferingId: source.offering.serviceOfferingId,
    scopeNodeId: source.offering.scopeNodeId,
    createdByPrincipalId: principalId,
    occurrenceId: occurrence?.occurrenceId ?? null,
    bookingSeriesId: null,
    recurrenceId: null,
    startInstant,
    endInstant,
    timeZone,
    partySize: command.partySize,
    participantIds: Object.freeze([
      principalId,
      ...command.participantIds.filter((id) => id !== principalId),
    ]),
    policySnapshot: createBookingLifecyclePolicySnapshot({
      approvalRequirementId,
      ...(approvalRequirementId === null ? {} : { approvalRule: approvalRule(source.resolvedPolicies) }),
      paymentRequirementId,
      paymentTiming: paymentRequirementId === null
        ? null
        : paymentTiming(source.resolvedPolicies),
      ...(refundPolicy === undefined ? {} : { refundPolicy }),
      assignmentRequirementIds,
      assignmentPolicy: source.assignmentPolicy?.assignmentPolicy ?? null,
      cancellationCutoffMinutes: nonnegativePolicyMinutes(
        source.resolvedPolicies,
        "cancellationCutoffMinutes",
      ),
      reschedulingCutoffMinutes: nonnegativePolicyMinutes(
        source.resolvedPolicies,
        "reschedulingCutoffMinutes",
      ),
    }),
    priceSnapshot: source.offering.priceDefinition,
    unmetRequirements: Object.freeze([
      approvalRequirementId,
      paymentRequirementId,
      ...assignmentRequirementIds,
    ].filter((id): id is string => id !== null)),
    holdExpiresInstant: holdMinutes === null
      ? null
      : new Date(
          new Date(source.databaseTime).getTime() + holdMinutes * 60_000,
        ).toISOString(),
    externalIdentifiers: Object.freeze({}),
    metadata: Object.freeze({}),
    createdInstant: source.databaseTime,
    allocations: allocationInputs(
      source,
      command.resourceSelections,
      startInstant,
      endInstant,
      timeZone,
    ),
  });
}

export async function preparePublicBookingExtension(input: Readonly<{
  prepare?: PublicBookingCreationPreparation;
  context: TrustedOrganizationContext;
  manager: EntityManager;
  offering: BookingCommandSourceSnapshot["offering"];
  series?: Readonly<{ memberCount: number; replacesBookingId?: string }>;
  extensionData: PublicBookingCreateCommand["extensionData"];
}>) {
  const { prepare, ...request } = input;
  if (request.extensionData !== undefined && prepare === undefined) {
    throw new StableError("BOOKING_EXTENSION_UNSUPPORTED", "Booking extension data is unsupported.");
  }
  return prepare?.(request);
}

export function preparePublicOperationalAllocations(
  source: BookingCommandSourceSnapshot,
  selections: readonly PublicResourceSelection[],
  startInstant: string,
  endInstant: string,
  timeZone: string,
) {
  const requirements = new Map(source.resourceRequirements.map((requirement) => [
    requirement.resourceRequirementId,
    requirement,
  ]));
  if (selections.some(({ requirementId }) => !requirements.has(requirementId))) {
    throw resourceAssignmentConflict();
  }
  return createInventoryAllocationInputs(source.resourceRequirements.flatMap(
    (requirement) => {
      const selected = selections.filter((selection) => (
        selection.requirementId === requirement.resourceRequirementId
        && selection.targetKind === "RESOURCE"
      )).map(({ targetId }) => targetId);
      const eligible = requirement.targetKind === "RESOURCE"
        ? [requirement.targetId]
        : [...requirement.eligibleResourceIds];
      const resourceIds = selected.length === 0
        ? eligible.slice(0, requirement.resourceCount)
        : selected;
      if (
        resourceIds.length !== requirement.resourceCount
        || new Set(resourceIds).size !== resourceIds.length
        || resourceIds.some((resourceId) => !eligible.includes(resourceId))
      ) {
        throw resourceAssignmentConflict();
      }
      return resourceIds.map((resourceId) => ({
        bookingAllocationId: randomUUID(),
        resourceRequirementId: requirement.resourceRequirementId,
        targetKind: "RESOURCE" as const,
        targetId: resourceId,
        quantity: requirement.capacityUnitsPerResource,
        allocationStartInstant: startInstant,
        allocationEndInstant: endInstant,
        timeZone,
      }));
    },
  ));
}

export function preparePublicRescheduleAllocations(
  booking: Booking,
  source: BookingCommandSourceSnapshot,
  selections: readonly PublicResourceSelection[],
  startInstant: string,
  endInstant: string,
  timeZone: string,
) {
  if (selections.length === 0) {
    return createInventoryAllocationInputs(booking.allocations.map((allocation) => ({
      ...allocation,
      bookingAllocationId: randomUUID(),
      allocationStartInstant: startInstant,
      allocationEndInstant: endInstant,
      timeZone,
    })));
  }
  const hasPendingAssignment = booking.policySnapshot.assignmentRequirementIds.some((requirementId) => (
    booking.unmetRequirements.includes(requirementId)
  ));
  return (hasPendingAssignment ? allocationInputs : preparePublicOperationalAllocations)(
    source, selections, startInstant, endInstant, timeZone,
  );
}

export function createBookingService(config: Readonly<{
  dataSource: DataSource;
  calendarBasePath?: string;
  expiredHoldActorPrincipalId?: string;
  retryOptions?: InventoryRetryOptions;
  transactionProbe?: BookingTransactionProbe;
  preparePublicCreation?: PublicBookingCreationPreparation;
}>): BookingService {
  if (
    typeof config !== "object"
    || config === null
    || typeof config.dataSource !== "object"
    || config.dataSource === null
    || !config.dataSource.isInitialized
    || (
      config.transactionProbe !== undefined
      && typeof config.transactionProbe !== "function"
    )
    || (
      config.preparePublicCreation !== undefined
      && typeof config.preparePublicCreation !== "function"
    )
  ) {
    throw new TypeError("Booking service configuration is invalid.");
  }
  const dataSource = config.dataSource;
  const prepare = config.preparePublicCreation;
  const expiredHoldActorPrincipalId = config.expiredHoldActorPrincipalId === undefined
    ? undefined
    : requireIdentifier(config.expiredHoldActorPrincipalId);
  const retryOptions = config.retryOptions ?? {};
  const transactionProbe = config.transactionProbe;

  const mutate = (
    context: TrustedOrganizationContext,
    plan: MutationPlan,
    creating = false,
  ) => {
    let attempt = 0;
    return retryInventoryTransaction(
      () => {
        attempt += 1;
        return runTypeOrmBookingTransitionTransaction(
          dataSource,
          async (manager) => {
            const operationScope = createOrganizationOperationScope(context);
            const idempotency = plan.idempotencyKey === null
              ? null
              : createIdempotencyService({
                  store: createTypeOrmIdempotencyRepository(dataSource, manager),
                });
            const claim = idempotency === null
              ? null
              : await idempotency.claim(operationScope, {
                  operationId: plan.operation,
                  key: plan.idempotencyKey as string,
                  requestValue: plan.requestValue,
                });
            const repository = createTypeOrmBookingTransitionRepository(
              dataSource,
              manager,
            );
            if (claim?.state === "REPLAY") {
              rejectRetiredCalDavReplay(plan.operation, plan.idempotencyKey);
              await plan.authorizeReplay?.(repository, manager);
              return claim.outcome;
            }
            const retainsAllocationHistory = ["booking.approve", "booking.assign", "booking.reassign", "booking.reschedule", "booking.changePartySize"]
              .includes(plan.operation);
            const endsScheduledBooking = plan.operation === "booking.complete" || plan.operation === "booking.markNoShow";
            const previous = retainsAllocationHistory || endsScheduledBooking
              ? await repository.findById(context, plan.bookingId, { deferInventoryLocks: true })
              : null;
            const booking = await plan.run(repository, manager);
            if (previous !== null && ["booking.approve", "booking.assign", "booking.reassign"].includes(plan.operation)) {
              await appendBookingInventoryReleaseRequests(dataSource, manager, plan.auditEntryId, [previous], [booking]);
            }
            if (previous !== null && endsScheduledBooking) {
              await appendBookingInventoryReleaseRequests(dataSource, manager, plan.auditEntryId, [previous], [], booking.updatedInstant);
            }
            if (plan.operation === "booking.create" || plan.operation === "booking.reschedule" || plan.operation === "booking.cancel") {
              await projectCalDavBookingInTransaction({
                operation: plan.operation, idempotencyKey: plan.idempotencyKey,
                bookingId: booking.bookingId, transaction: manager,
              });
            }
            if (plan.operation === "booking.cancel" && booking.bookingSeriesId !== null
              && config.calendarBasePath !== undefined) {
              await projectBookingSeriesCalendar({
                dataSource,
                manager,
                organizationId: booking.organizationId,
                bookingSeriesIds: new Set([booking.bookingSeriesId]),
                basePath: config.calendarBasePath,
              });
            }
            const storedOutcome = outcome(booking, creating);
            const audit = createAuditService({
              store: createTypeOrmAuditRepository(dataSource, manager),
            });
            const allocationHistory = await previousAllocationAuditSummary(audit, context, plan.auditEntryId, previous, booking);
            await audit.append(context, createAuditAppendInput({
              auditEntryId: plan.auditEntryId,
              action: plan.action,
              target: { type: "booking", id: booking.bookingId },
              changeSummary: {
                ...allocationHistory,
                allocationIds: booking.allocations.map(
                  ({ bookingAllocationId }) => bookingAllocationId,
                ),
                partySize: booking.partySize,
                status: booking.status,
              },
            }));
            await createTypeOrmOutboxRepository(dataSource, manager).append({
              schemaVersion: 1,
              eventId: plan.auditEntryId,
              eventType: plan.action,
              scope: {
                kind: "ORGANIZATION",
                organizationId: context.organizationId,
              },
              aggregate: { type: "booking", id: booking.bookingId },
              payload: {
                allocationCount: booking.allocations.length,
                allocationIdsDigest: digestIdentifiers(
                  booking.allocations.map(
                    ({ bookingAllocationId }) => bookingAllocationId,
                  ),
                ),
                partySize: booking.partySize,
                status: booking.status,
              },
              jobId: "delivery.booking-domain-event",
              attemptLimit: 8,
            });
            if (plan.action === "booking.rejected") {
              await appendRejectedBookingRefund(dataSource, manager, context, booking);
            }
            const completedOutcome = idempotency === null || claim === null
              ? storedOutcome
              : await idempotency.complete(
                  operationScope,
                  claim.claimId,
                  storedOutcome,
                );
            await transactionProbe?.({ attempt, phase: "BEFORE_COMMIT" });
            return completedOutcome;
          },
        );
      },
      retryOptions,
    );
  };

  const find = async (
    repository: TypeOrmBookingTransitionRepository,
    context: TrustedOrganizationContext,
    bookingId: string,
    options?: Parameters<TypeOrmBookingTransitionRepository["findById"]>[2],
  ) => {
    const booking = await repository.findById(context, bookingId, options);
    if (booking === null) {
      throw tenantRecordNotFound();
    }
    return booking;
  };

  const loadCommandSource = (
    manager: EntityManager,
    context: TrustedOrganizationContext,
    booking: Booking,
    occurrenceId: string | null,
    selections: readonly PublicResourceSelection[],
  ) => createTypeOrmBookingCommandSourceRepository(dataSource, manager).load(
    createOrganizationOperationScope(context),
    {
      serviceOfferingId: booking.serviceOfferingId,
      occurrenceId,
      requestedResourceIds: Object.freeze(selections.flatMap((selection) => (
        selection.targetKind === "RESOURCE" ? [selection.targetId] : []
      ))),
    },
    "existing-booking",
  );

  const currentInstant = async (manager: EntityManager) => (
    (await readDatabaseTime(manager)).toISOString()
  );

  return Object.freeze<BookingService>({
    createPublic(context, suppliedInput) {
      const input = createPublicBookingCreateCommand(suppliedInput);
      const bookingId = randomUUID();
      const scope = createOrganizationOperationScope(context);
      const permissionId = "reserbase.booking.create";
      const requireCreationAuthority = async (manager: EntityManager) => {
        if (!context.permissions.some((permission) => permission.permissionId === permissionId)
          || !await hasLiveOperationPermission(manager, scope, permissionId)) {
          throw new StableError("AUTHORIZATION_DENIED", "The public operation is not authorized.");
        }
      };
      return mutate(context, {
        action: "booking.created",
        auditEntryId: randomUUID(),
        bookingId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking.create",
        requestValue: input,
        authorizeReplay: (_repository, manager) => requireCreationAuthority(manager),
        async run(repository, manager) {
          await requireCreationAuthority(manager);
          const source = await createTypeOrmBookingCommandSourceRepository(
            dataSource,
            manager,
          ).load(scope, {
            serviceOfferingId: input.serviceOfferingId,
            occurrenceId: input.requestedTime.kind === "FIXED_OCCURRENCE"
              ? input.requestedTime.occurrenceId
              : null,
            requestedResourceIds: Object.freeze(input.resourceSelections.flatMap(
              (selection) => selection.targetKind === "RESOURCE"
                ? [selection.targetId]
                : [],
            )),
          });
          const extension = await preparePublicBookingExtension({
            prepare,
            context,
            manager,
            offering: source.offering,
            extensionData: input.extensionData,
          });
          const prepared = preparePublicBookingStartInput(context, input, source, bookingId);
          if (source.occurrence?.capacityState === "FINITE") {
            await expireFixedOccurrenceHoldsInTransaction(dataSource, manager, {
              organizationId: prepared.organizationId,
              serviceOfferingId: prepared.serviceOfferingId,
              occurrenceId: source.occurrence.occurrenceId,
              actorPrincipalId: expiredHoldActorPrincipalId ?? prepared.createdByPrincipalId,
              now: new Date(source.databaseTime),
              requestId: context.requestId,
            });
          }
          const booking = await repository.apply(context, startBooking({
            ...prepared,
            externalIdentifiers: extension?.externalIdentifiers ?? prepared.externalIdentifiers,
          }), { deriveResourceTimeZones: true, retryFixedHoldReclamation: true });
          await extension?.persist(booking.bookingId);
          return booking;
        },
      }, true);
    },

    approvePublic(context, suppliedInput) {
      const input = createPublicBookingApproveCommand(suppliedInput);
      return mutate(context, {
        action: "booking.approved",
        auditEntryId: randomUUID(),
        bookingId: input.bookingId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking.approve",
        requestValue: input,
        async run(repository, manager) {
          const booking = await find(repository, context, input.bookingId);
          const source = await loadCommandSource(
            manager,
            context,
            booking,
            booking.occurrenceId,
            input.resourceSelections,
          );
          const replacements = preparePublicOperationalAllocations(
            source,
            input.resourceSelections,
            booking.startInstant,
            booking.endInstant,
            booking.timeZone,
          );
          await repository.requireApprovalAuthority(
            context,
            booking,
            resourceIds([...booking.allocations, ...replacements]),
          );
          return repository.apply(
            context,
            approveBooking(booking, {
              approvedInstant: await currentInstant(manager),
              requirementId: input.requirementId,
            }),
            {
              operation: "APPROVAL",
              ...(replacements.length === 0 ? {} : {
                allowOperationalSelection: true,
                deriveResourceTimeZones: true,
                replacementAllocations: replacements,
              }),
            },
          );
        },
      });
    },

    rejectPublic(context, suppliedInput) {
      const input = createPublicBookingRejectCommand(suppliedInput);
      const auditEntryId = randomUUID();
      return mutate(context, {
        action: "booking.rejected",
        auditEntryId,
        bookingId: input.bookingId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking.reject",
        requestValue: input,
        async run(repository, manager) {
          const booking = await find(repository, context, input.bookingId);
          await repository.requireManagementAuthority(
            context,
            booking,
            resourceIds(booking.allocations),
            { managerOnly: true },
          );
          const rejected = await repository.apply(
            context,
            rejectBooking(booking, await currentInstant(manager)),
          );
          await appendBookingInventoryReleaseRequests(dataSource, manager, auditEntryId, [booking], []);
          return rejected;
        },
      });
    },

    assignPublic(context, suppliedInput) {
      const input = createPublicBookingAssignCommand(suppliedInput);
      return mutate(context, {
        action: "booking.assigned",
        auditEntryId: randomUUID(),
        bookingId: input.bookingId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking.assign",
        requestValue: input,
        async run(repository, manager) {
          const booking = await find(repository, context, input.bookingId);
          const source = await loadCommandSource(
            manager,
            context,
            booking,
            booking.occurrenceId,
            input.resourceSelections,
          );
          const replacements = preparePublicOperationalAllocations(
            source,
            input.resourceSelections,
            booking.startInstant,
            booking.endInstant,
            booking.timeZone,
          );
          await repository.requireManagementAuthority(
            context,
            booking,
            resourceIds([...booking.allocations, ...replacements]),
            { permissionId: "reserbase.booking.assign" },
          );
          if (!booking.policySnapshot.assignmentRequirementIds.includes(
            input.requirementId,
          )) {
            throw new TypeError(
              "Assignment operation requires an assignment requirement.",
            );
          }
          return repository.apply(
            context,
            satisfyBookingRequirement(booking, {
              requirementId: input.requirementId,
              satisfiedInstant: await currentInstant(manager),
            }),
            {
              allowOperationalSelection: true,
              deriveResourceTimeZones: true,
              operation: "ASSIGNMENT",
              replacementAllocations: replacements,
            },
          );
        },
      });
    },

    reassignPublic(context, suppliedInput) {
      const input = createPublicBookingReassignCommand(suppliedInput);
      return mutate(context, {
        action: "booking.reassigned",
        auditEntryId: randomUUID(),
        bookingId: input.bookingId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking.reassign",
        requestValue: input,
        async run(repository, manager) {
          const booking = await find(repository, context, input.bookingId);
          const source = await loadCommandSource(
            manager,
            context,
            booking,
            booking.occurrenceId,
            input.resourceSelections,
          );
          const replacements = preparePublicOperationalAllocations(
            source,
            input.resourceSelections,
            booking.startInstant,
            booking.endInstant,
            booking.timeZone,
          );
          await repository.requireManagementAuthority(
            context,
            booking,
            resourceIds([...booking.allocations, ...replacements]),
            { permissionId: "reserbase.booking.assign" },
          );
          return repository.apply(
            context,
            rescheduleBooking(booking, {
              allocations: replacements,
              startInstant: booking.startInstant,
              endInstant: booking.endInstant,
              timeZone: booking.timeZone,
              rescheduledInstant: await currentInstant(manager),
            }),
            { allowOperationalSelection: true, deriveResourceTimeZones: true, operation: "REASSIGNMENT" },
          );
        },
      });
    },

    reschedulePublic(context, suppliedInput) {
      const input = createPublicBookingRescheduleCommand(suppliedInput);
      const auditEntryId = randomUUID();
      return mutate(context, {
        action: "booking.rescheduled",
        auditEntryId,
        bookingId: input.bookingId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking.reschedule",
        requestValue: input,
        async run(repository, manager) {
          const occurrenceId = input.requestedTime.kind === "FIXED_OCCURRENCE"
            ? input.requestedTime.occurrenceId
            : null;
          const booking = await find(repository, context, input.bookingId, {
            deferInventoryLocks: occurrenceId !== null,
          });
          if ((booking.occurrenceId === null) !== (occurrenceId === null)) {
            throw tenantRecordNotFound();
          }
          const source = await loadCommandSource(
            manager,
            context,
            booking,
            occurrenceId,
            input.resourceSelections,
          );
          requireExpectedOccurrenceInterval(input.requestedTime, source);
          const startInstant = source.occurrence?.startInstant
            ?? (input.requestedTime.kind === "ON_DEMAND"
              ? input.requestedTime.startInstant
              : "");
          const endInstant = source.occurrence?.endInstant
            ?? (input.requestedTime.kind === "ON_DEMAND"
              ? input.requestedTime.endInstant
              : "");
          requirePublicOfferingSchedule(source, startInstant, endInstant);
          const timeZone = source.occurrence?.timeZone
            ?? (input.requestedTime.kind === "ON_DEMAND"
              ? input.requestedTime.timeZone
              : "");
          const replacements = preparePublicRescheduleAllocations(
            booking, source, input.resourceSelections, startInstant, endInstant, timeZone,
          );
          const authority = await requireParticipantOrManager(
            repository,
            context,
            booking,
            resourceIds([...booking.allocations, ...replacements]),
          );
          const transition = rescheduleBooking(booking, {
            ...(occurrenceId === null ? {} : { occurrenceId }),
            allocations: replacements,
            startInstant,
            endInstant,
            timeZone,
            rescheduledInstant: await currentInstant(manager),
          });
          if (
            source.occurrence?.capacityState === "FINITE"
            && booking.occurrenceId !== source.occurrence.occurrenceId
          ) {
            await expireFixedOccurrenceHoldsInTransaction(dataSource, manager, {
              organizationId: booking.organizationId,
              serviceOfferingId: booking.serviceOfferingId,
              occurrenceId: source.occurrence.occurrenceId,
              actorPrincipalId: expiredHoldActorPrincipalId ?? authenticatedPrincipalId(context),
              now: new Date(source.databaseTime),
              requestId: context.requestId,
            });
          }
          const changed = await repository.apply(
            context,
            transition,
            {
              allowOperationalSelection: true,
              deriveResourceTimeZones: true,
              operation: "RESCHEDULE",
              preserveResourceTargets: authority === "PARTICIPANT",
            },
          );
          await appendBookingInventoryReleaseRequests(dataSource, manager, auditEntryId, [booking], [changed]);
          return changed;
        },
      });
    },

    changePartySizePublic(context, suppliedInput) {
      const input = createPublicBookingPartySizeCommand(suppliedInput);
      const auditEntryId = randomUUID();
      return mutate(context, {
        action: "booking.party_size.changed",
        auditEntryId,
        bookingId: input.bookingId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking.changePartySize",
        requestValue: input,
        async run(repository, manager) {
          await expireFixedPartyGrowthHoldsInTransaction(dataSource, manager, {
            organizationId: context.organizationId,
            bookingId: input.bookingId,
            partySize: input.partySize,
            actorPrincipalId: expiredHoldActorPrincipalId ?? authenticatedPrincipalId(context),
            requestId: context.requestId,
          });
          const booking = await find(repository, context, input.bookingId);
          await requireParticipantOrManager(
            repository,
            context,
            booking,
            resourceIds(booking.allocations),
          );
          if (input.resourceSelections.some((selection) => (
            !booking.allocations.some((allocation) => (
              allocation.resourceRequirementId === selection.requirementId
              && allocation.targetKind === selection.targetKind
              && allocation.targetId === selection.targetId
            ))
          ))) {
            throw resourceAssignmentConflict();
          }
          const changed = await repository.apply(
            context,
            changeBookingPartySize(booking, {
              allocations: booking.allocations,
              changedInstant: await currentInstant(manager),
              partySize: input.partySize,
            }),
            { allowOperationalSelection: true, operation: "PARTY_SIZE" },
          );
          await appendBookingInventoryReleaseRequests(dataSource, manager, auditEntryId, [booking], [changed]);
          return changed;
        },
      });
    },

    cancelPublic(context, suppliedInput) {
      const input = createPublicBookingCancelCommand(suppliedInput);
      const principalId = authenticatedPrincipalId(context);
      const auditEntryId = randomUUID();
      return mutate(context, {
        action: "booking.cancelled",
        auditEntryId,
        bookingId: input.bookingId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking.cancel",
        requestValue: input,
        async run(repository, manager) {
          const booking = await find(repository, context, input.bookingId);
          await requireParticipantOrManager(
            repository,
            context,
            booking,
            resourceIds(booking.allocations),
          );
          const cancelled = await repository.apply(context, cancelBooking(booking, {
            cancelledByPrincipalId: principalId,
            cancelledInstant: await currentInstant(manager),
            reason: input.reason,
          }));
          await appendBookingInventoryReleaseRequests(dataSource, manager, auditEntryId, [booking], []);
          return cancelled;
        },
      });
    },

    confirmHoldPublic(context, suppliedInput) {
      const input = createPublicBookingConfirmHoldCommand(suppliedInput);
      const principalId = authenticatedPrincipalId(context);
      const scope = createOrganizationOperationScope(context);
      const permissionId = "reserbase.booking.create";
      const authorizedBooking = async (repository: TypeOrmBookingTransitionRepository, manager: EntityManager, replay = false) => {
        if (!context.permissions.some((permission) => permission.permissionId === permissionId)
          || !await hasLiveOperationPermission(manager, scope, permissionId)) {
          throw tenantRecordNotFound();
        }
        const booking = await find(repository, context, input.bookingId, { deferInventoryLocks: replay });
        if (booking.createdByPrincipalId !== principalId && !booking.participantIds.includes(principalId)) {
          throw tenantRecordNotFound();
        }
        return booking;
      };
      return mutate(context, {
        action: "booking.hold.confirmed",
        auditEntryId: randomUUID(),
        bookingId: input.bookingId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking.confirmHold",
        requestValue: input,
        authorizeReplay: (repository, manager) => authorizedBooking(repository, manager, true),
        async run(repository, manager) {
          const booking = await authorizedBooking(repository, manager);
          if (waitlistEntryIdForBooking(booking) !== null) throw bookingHoldConfirmationConflict();
          const now = (await readDatabaseTime(manager, { wallClock: true })).toISOString();
          return repository.apply(context, confirmBookingHold(booking, now));
        },
      });
    },

    completePublic(context, suppliedInput) {
      const input = createPublicBookingCompleteCommand(suppliedInput);
      const principalId = authenticatedPrincipalId(context);
      return mutate(context, {
        action: "booking.completed",
        auditEntryId: randomUUID(),
        bookingId: input.bookingId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking.complete",
        requestValue: input,
        async run(repository, manager) {
          const booking = await find(repository, context, input.bookingId);
          await repository.requireManagementAuthority(
            context,
            booking,
            resourceIds(booking.allocations),
          );
          return repository.apply(context, completeBooking(booking, {
            completedByPrincipalId: principalId,
            completedInstant: await currentInstant(manager),
          }));
        },
      });
    },

    markNoShowPublic(context, suppliedInput) {
      const input = createPublicBookingNoShowCommand(suppliedInput);
      return mutate(context, {
        action: "booking.no_show.marked",
        auditEntryId: randomUUID(),
        bookingId: input.bookingId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking.markNoShow",
        requestValue: input,
        async run(repository, manager) {
          const booking = await find(repository, context, input.bookingId);
          await repository.requireManagementAuthority(
            context,
            booking,
            resourceIds(booking.allocations),
          );
          return repository.apply(
            context,
            markBookingNoShow(booking, await currentInstant(manager)),
          );
        },
      });
    },

    async create(context, suppliedInput) {
      const principalId = authenticatedPrincipalId(context);
      const organizationId = requireTrustedOrganizationId(context);
      const { auditEntryId, booking: suppliedBooking, idempotencyKey } = suppliedInput;
      const requestValue = createIdempotencyClaimInput({
        operationId: "booking.create",
        key: idempotencyKey,
        requestValue: suppliedBooking,
      }).requestValue;
      const transition = startBooking(suppliedBooking);
      const { booking } = transition;
      const input = {
        ...requestValue as BookingStartInput,
        policySnapshot: booking.policySnapshot,
      };
      return mutate(context, {
        action: "booking.created",
        auditEntryId,
        bookingId: booking.bookingId,
        idempotencyKey,
        operation: "booking.create",
        requestValue,
        async run(repository, manager) {
          if (
            booking.organizationId !== organizationId
            || booking.createdByPrincipalId !== principalId
          ) {
            throw tenantRecordNotFound();
          }
          const extension = prepare === undefined
            ? undefined
            : await preparePublicBookingExtension({
                prepare,
                context,
                manager,
                offering: (await createTypeOrmBookingCommandSourceRepository(dataSource, manager)
                  .load(createOrganizationOperationScope(context), {
                    serviceOfferingId: booking.serviceOfferingId,
                    occurrenceId: null,
                    requestedResourceIds: [],
                  })).offering,
                extensionData: undefined,
              });
          await reclaimFixedBookingHolds(
            dataSource, manager, context, expiredHoldActorPrincipalId ?? principalId, [booking],
          );
          const created = await repository.apply(context, extension === undefined
            ? transition
            : startBooking({ ...input, externalIdentifiers: extension.externalIdentifiers }), {
            retryFixedHoldReclamation: true,
          });
          await extension?.persist(created.bookingId);
          return created;
        },
      }, true);
    },

    async approve(context, suppliedInput) {
      const input = {
        ...suppliedInput,
        replacementAllocations: suppliedInput.replacementAllocations === undefined
          ? undefined
          : snapshotAllocations(suppliedInput.replacementAllocations),
      };
      return mutate(context, {
        action: "booking.approved",
        auditEntryId: input.auditEntryId,
        bookingId: input.bookingId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking.approve",
        requestValue: {
          approvedInstant: input.approvedInstant,
          bookingId: input.bookingId,
          replacementAllocations: input.replacementAllocations ?? null,
          requirementId: input.requirementId,
        },
        async run(repository) {
          const booking = await find(repository, context, input.bookingId);
          await repository.requireApprovalAuthority(
            context,
            booking,
            resourceIds([
              ...booking.allocations,
              ...(input.replacementAllocations ?? []),
            ]),
          );
          if (
            booking.policySnapshot.assignmentPolicy === "ASSIGN_AT_APPROVAL"
            && booking.unmetRequirements.some((requirementId) => (
              booking.policySnapshot.assignmentRequirementIds.includes(
                requirementId,
              )
            ))
            && (input.replacementAllocations?.length ?? 0) === 0
          ) {
            throw resourceAssignmentConflict();
          }
          return repository.apply(
            context,
            approveBooking(booking, {
              approvedInstant: input.approvedInstant,
              requirementId: input.requirementId,
            }),
            {
              operation: "APPROVAL",
              ...(input.replacementAllocations === undefined ? {} : {
                allowOperationalSelection: true,
                replacementAllocations: input.replacementAllocations,
              }),
            },
          );
        },
      });
    },

    async assign(context, suppliedInput) {
      const input = {
        ...suppliedInput,
        replacementAllocations: snapshotAllocations(suppliedInput.replacementAllocations),
      };
      return mutate(context, {
        action: "booking.assigned",
        auditEntryId: input.auditEntryId,
        bookingId: input.bookingId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking.assign",
        requestValue: {
          assignedInstant: input.assignedInstant,
          bookingId: input.bookingId,
          replacementAllocations: input.replacementAllocations,
          requirementId: input.requirementId,
        },
        async run(repository) {
          const booking = await find(repository, context, input.bookingId);
          await repository.requireManagementAuthority(
            context,
            booking,
            resourceIds([
              ...booking.allocations,
              ...input.replacementAllocations,
            ]),
            { managerOnly: true },
          );
          if (
            !booking.policySnapshot.assignmentRequirementIds.includes(
              input.requirementId,
            )
          ) {
            throw new TypeError(
              "Assignment operation requires an assignment requirement.",
            );
          }
          return repository.apply(
            context,
            satisfyBookingRequirement(booking, {
              requirementId: input.requirementId,
              satisfiedInstant: input.assignedInstant,
            }),
            {
              allowOperationalSelection: true,
              operation: "ASSIGNMENT",
              replacementAllocations: input.replacementAllocations,
            },
          );
        },
      });
    },

    async reassign(context, suppliedInput) {
      const input = {
        ...suppliedInput,
        replacementAllocations: snapshotAllocations(suppliedInput.replacementAllocations),
      };
      return mutate(context, {
        action: "booking.reassigned",
        auditEntryId: input.auditEntryId,
        bookingId: input.bookingId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking.reassign",
        requestValue: {
          bookingId: input.bookingId,
          reassignedInstant: input.reassignedInstant,
          replacementAllocations: input.replacementAllocations,
        },
        async run(repository) {
          const booking = await find(repository, context, input.bookingId);
          await repository.requireManagementAuthority(
            context,
            booking,
            resourceIds([
              ...booking.allocations,
              ...input.replacementAllocations,
            ]),
            { managerOnly: true },
          );
          return repository.apply(
            context,
            rescheduleBooking(booking, {
              allocations: input.replacementAllocations,
              startInstant: booking.startInstant,
              endInstant: booking.endInstant,
              timeZone: booking.timeZone,
              rescheduledInstant: input.reassignedInstant,
            }),
            {
              allowOperationalSelection: true,
              operation: "REASSIGNMENT",
            },
          );
        },
      });
    },

    async reschedule(context, suppliedInput) {
      const input = {
        ...suppliedInput,
        allocations: snapshotAllocations(suppliedInput.allocations),
      };
      return mutate(context, {
        action: "booking.rescheduled",
        auditEntryId: input.auditEntryId,
        bookingId: input.bookingId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking.reschedule",
        requestValue: {
          allocations: input.allocations,
          bookingId: input.bookingId,
          endInstant: input.endInstant,
          rescheduledInstant: input.rescheduledInstant,
          startInstant: input.startInstant,
          timeZone: input.timeZone,
        },
        async run(repository, manager) {
          const booking = await find(repository, context, input.bookingId);
          const authority = await requireParticipantOrManager(
            repository,
            context,
            booking,
            resourceIds([...booking.allocations, ...input.allocations]),
          );
          const changed = await repository.apply(
            context,
            rescheduleBooking(booking, {
              allocations: input.allocations,
              startInstant: input.startInstant,
              endInstant: input.endInstant,
              timeZone: input.timeZone,
              rescheduledInstant: input.rescheduledInstant,
            }),
            {
              allowOperationalSelection: true,
              operation: "RESCHEDULE",
              preserveResourceTargets: authority === "PARTICIPANT",
            },
          );
          await appendBookingInventoryReleaseRequests(dataSource, manager, input.auditEntryId, [booking], [changed]);
          return changed;
        },
      });
    },

    async changePartySize(context, suppliedInput) {
      const input = {
        ...suppliedInput,
        allocations: snapshotAllocations(suppliedInput.allocations),
      };
      return mutate(context, {
        action: "booking.party_size.changed",
        auditEntryId: input.auditEntryId,
        bookingId: input.bookingId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking.changePartySize",
        requestValue: {
          allocations: input.allocations,
          bookingId: input.bookingId,
          changedInstant: input.changedInstant,
          partySize: input.partySize,
        },
        async run(repository, manager) {
          const booking = await find(repository, context, input.bookingId, {
            deferInventoryLocks: true,
          });
          await requireParticipantOrManager(
            repository,
            context,
            booking,
            resourceIds([...booking.allocations, ...input.allocations]),
          );
          const transition = changeBookingPartySize(booking, {
            allocations: input.allocations,
            changedInstant: input.changedInstant,
            partySize: input.partySize,
          });
          if (transition.booking.partySize > booking.partySize) {
            await reclaimFixedBookingHolds(
              dataSource,
              manager,
              context,
              expiredHoldActorPrincipalId ?? authenticatedPrincipalId(context),
              [booking],
            );
          }
          const changed = await repository.apply(context, transition, {
            allowOperationalSelection: true,
            operation: "PARTY_SIZE",
          });
          await appendBookingInventoryReleaseRequests(dataSource, manager, input.auditEntryId, [booking], [changed]);
          return changed;
        },
      });
    },

    async cancel(context, suppliedInput) {
      const input = { ...suppliedInput };
      const principalId = authenticatedPrincipalId(context);
      return mutate(context, {
        action: "booking.cancelled",
        auditEntryId: input.auditEntryId,
        bookingId: input.bookingId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking.cancel",
        requestValue: {
          bookingId: input.bookingId,
          cancelledInstant: input.cancelledInstant,
          reason: input.reason,
        },
        async run(repository, manager) {
          const booking = await find(repository, context, input.bookingId);
          await requireParticipantOrManager(
            repository,
            context,
            booking,
            resourceIds(booking.allocations),
          );
          const cancelled = await repository.apply(context, cancelBooking(booking, {
            cancelledByPrincipalId: principalId,
            cancelledInstant: input.cancelledInstant,
            reason: input.reason,
          }));
          await appendBookingInventoryReleaseRequests(dataSource, manager, input.auditEntryId, [booking], []);
          return cancelled;
        },
      });
    },

    async reject(context, suppliedInput) {
      const input = { ...suppliedInput };
      return mutate(context, {
        action: "booking.rejected",
        auditEntryId: input.auditEntryId,
        bookingId: input.bookingId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking.reject",
        requestValue: {
          bookingId: input.bookingId,
          rejectedInstant: input.rejectedInstant,
        },
        async run(repository, manager) {
          const booking = await find(repository, context, input.bookingId);
          await repository.requireManagementAuthority(
            context,
            booking,
            resourceIds(booking.allocations),
            { managerOnly: true },
          );
          const rejected = await repository.apply(
            context,
            rejectBooking(booking, input.rejectedInstant),
          );
          await appendBookingInventoryReleaseRequests(dataSource, manager, input.auditEntryId, [booking], []);
          return rejected;
        },
      });
    },

    async complete(context, suppliedInput) {
      const input = { ...suppliedInput };
      const principalId = authenticatedPrincipalId(context);
      return mutate(context, {
        action: "booking.completed",
        auditEntryId: input.auditEntryId,
        bookingId: input.bookingId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking.complete",
        requestValue: {
          bookingId: input.bookingId,
          completedInstant: input.completedInstant,
        },
        async run(repository) {
          const booking = await find(repository, context, input.bookingId);
          await repository.requireManagementAuthority(
            context,
            booking,
            resourceIds(booking.allocations),
          );
          return repository.apply(context, completeBooking(booking, {
            completedByPrincipalId: principalId,
            completedInstant: input.completedInstant,
          }));
        },
      });
    },

    async markNoShow(context, suppliedInput) {
      const input = { ...suppliedInput };
      return mutate(context, {
        action: "booking.no_show.marked",
        auditEntryId: input.auditEntryId,
        bookingId: input.bookingId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking.markNoShow",
        requestValue: {
          bookingId: input.bookingId,
          noShowInstant: input.noShowInstant,
        },
        async run(repository) {
          const booking = await find(repository, context, input.bookingId);
          await repository.requireManagementAuthority(
            context,
            booking,
            resourceIds(booking.allocations),
          );
          return repository.apply(
            context,
            markBookingNoShow(booking, input.noShowInstant),
          );
        },
      });
    },
  });
}
