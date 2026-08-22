export type ReservationDatabaseDialect = "mysql" | "postgres" | "sqlite";
export type ReservationNamespaceMode = "mysql-database" | "mysql-prefix"
  | "postgres-schema" | "sqlite-prefix";
export type ReservationDatabaseProcessMode =
  | "INDEPENDENT_PROCESSES"
  | "SINGLE_PROCESS";

export interface ReservationFragmentCounts {
  readonly allocations: number;
  readonly audits: number;
  readonly bookings: number;
  readonly idempotencyRecords: number;
  readonly series: number;
}

export interface ReservationProcessEvidence {
  readonly applicationProcessIds: readonly number[];
  readonly barrierParticipants: number;
  readonly clientCount: number;
  readonly readyClientCount: number;
  readonly workerProcessIds: readonly number[];
}

export interface ReservationRetryAttempt {
  readonly attempt: number;
  readonly completionFragments: ReservationFragmentCounts;
  readonly phase: "BEFORE_COMMIT";
  readonly transientCode: string | null;
}

export interface ReservationMigrationObjectSet {
  readonly checks: readonly string[];
  readonly foreignKeys: readonly string[];
  readonly history: readonly string[];
  readonly indexes: readonly string[];
  readonly tables: readonly string[];
  readonly uniques: readonly string[];
}

export interface ReservationMigrationSnapshot {
  readonly actual: ReservationMigrationObjectSet;
  readonly direction: "DOWN" | "UP";
  readonly label: string;
  readonly namespaceExists: boolean;
  readonly stageTwoReverse: boolean;
}

export interface ReservationEngineContractHarness {
  readonly dialect: ReservationDatabaseDialect;
  readonly name: string;
  readonly namespaceMode: ReservationNamespaceMode;
  readonly processMode: ReservationDatabaseProcessMode;
  finiteOccurrenceContention(): Promise<Readonly<{
    allocationCount: number;
    availableBefore: number;
    bookingCount: number;
    clientCount: number;
    committedQuantity: number;
    allocationsPerWinner: number;
    linkedWinnerBookingIds: readonly string[];
    loserCodes: readonly string[];
    process: ReservationProcessEvidence;
    reservedQuantity: number;
    winnerBookingIds: readonly string[];
  }>>;
  onDemandContention(): Promise<Readonly<{
    activeQuantity: number;
    allocationCount: number;
    availableBefore: number;
    bookingCount: number;
    clientCount: number;
    loserCodes: readonly string[];
    process: ReservationProcessEvidence;
    winnerBookingIds: readonly string[];
  }>>;
  boundaryAndBufferOverlap(): Promise<Readonly<{
    acceptedBookingIds: readonly string[];
    boundaryBookingId: string;
    bufferOverlapCode: string;
    bufferOverlapFragments: ReservationFragmentCounts;
    overlappingCode: string;
    overlappingFragments: ReservationFragmentCounts;
    process: ReservationProcessEvidence;
  }>>;
  canonicalGuardOrdering(): Promise<Readonly<{
    firstInputOrder: readonly string[];
    firstOrder: readonly string[];
    partialFragments: ReservationFragmentCounts;
    process: ReservationProcessEvidence;
    secondInputOrder: readonly string[];
    secondOrder: readonly string[];
  }>>;
  transientRetry(): Promise<Readonly<{
    attempts: readonly ReservationRetryAttempt[];
    fragments: ReservationFragmentCounts;
  }>>;
  retryExhaustion(): Promise<Readonly<{
    attempts: readonly ReservationRetryAttempt[];
    errorCode: string;
    fragments: ReservationFragmentCounts;
    retryable: boolean;
  }>>;
  concurrentIdempotency(): Promise<Readonly<{
    callerOutcomes: readonly string[];
    executionCount: number;
    fingerprints: readonly string[];
    fragments: ReservationFragmentCounts;
    idempotencyKeys: readonly string[];
    persistedOutcome: string;
    process: ReservationProcessEvidence;
  }>>;
  interruptionBeforeCommit(): Promise<Readonly<{
    exitSignal: string | null;
    fragments: ReservationFragmentCounts;
    killed: boolean;
    lockReleased: boolean;
    parentProcessId: number;
    readyCount: number;
    readyPhase: "BEFORE_COMMIT";
    reservedQuantity: number;
    workerProcessId: number;
  }>>;
  interruptionAfterCommit(): Promise<Readonly<{
    exitSignal: string | null;
    fragments: ReservationFragmentCounts;
    killed: boolean;
    parentProcessId: number;
    persistedOutcome: string;
    readyCount: number;
    readyPhase: "AFTER_COMMIT";
    replayedOutcome: string;
    reservedQuantity: number;
    workerProcessId: number;
  }>>;
  expiredHoldExclusion(): Promise<Readonly<{
    activeQuantity: number;
    databaseInstant: string;
    expiredHoldAllocationBookingId: string;
    expiredHoldBookingId: string;
    expiredHoldExpiresInstant: string;
    expiredHoldStatus: string;
    replacementAllocationBookingId: string;
    replacementBookingId: string;
    replacementStatus: string;
  }>>;
  competingTransitions(): Promise<Readonly<{
    activeQuantity: number;
    capacity: number;
    counterQuantity: number;
    minimumObservedCounter: number;
    operations: readonly Readonly<{
      code: string | null;
      committed: boolean;
      kind: "CANCEL" | "PARTY_SIZE" | "RESCHEDULE";
      stateAfter: string;
      stateBefore: string;
      oldStatePreservedOnFailure: boolean;
    }>[];
    process: ReservationProcessEvidence;
    promotionJobCount: number;
  }>>;
  atomicSeriesConflict(): Promise<Readonly<{
    fragments: ReservationFragmentCounts;
    occurrenceReservedQuantities: readonly number[];
    process: ReservationProcessEvidence;
    stableConflictCode: string;
  }>>;
  maximumSeriesPersistence(): Promise<Readonly<{
    allocationCount: number;
    auditCount: number;
    bookingCount: number;
    bookingOccurrenceLinkCount: number;
    conflictCode: string;
    conflictCounterQuantitiesAfter: readonly number[];
    conflictCounterQuantitiesBefore: readonly number[];
    conflictFragments: ReservationFragmentCounts;
    distinctRecurrenceCount: number;
    idempotencyCount: number;
    occurrenceCounterQuantity: number;
    occurrenceCount: number;
    seriesCount: number;
  }>>;
  unrelatedResourceProgress(): Promise<Readonly<{
    blockedResourceCommitted: boolean;
    distinctGuardIds: readonly string[];
    hotResourceBlockedBeforeRelease: boolean;
    releaseDelayMilliseconds: number;
    process: ReservationProcessEvidence;
    sameResourceWriteBlockedBeforeRelease: boolean;
    unrelatedReadBeforeRelease: boolean;
    unrelatedReadMilliseconds: number;
    unrelatedWriteBeforeRelease: boolean;
    unrelatedWriteEventuallyCommitted: boolean;
    unrelatedWriteMilliseconds: number;
  }>>;
  tenantIsolation(): Promise<Readonly<{
    attempts: readonly Readonly<{
      family: "ALLOCATION" | "BOOKING" | "GUARD" | "OCCURRENCE"
        | "OFFERING" | "OVERRIDE" | "REQUIREMENT" | "RESOURCE"
        | "SCHEDULE" | "SERIES"
        | "WAITLIST_RELATION";
      foreignMarker: string;
      identifier: string;
      requestedOrganizationId: string;
      stableErrorCode: string;
      storedOrganizationId: string;
      sourceMarker: string;
      visible: boolean;
    }>[];
  }>>;
  migrationReversal(): Promise<Readonly<{
    finalNamespaceExists: boolean;
    hostMarkerActual: string;
    snapshots: readonly ReservationMigrationSnapshot[];
  }>>;
}

export interface ReservationEngineContractCase {
  readonly name: string;
  readonly run: () => Promise<void>;
}

function invariant(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

function exact(actual: unknown, expected: unknown, message: string) {
  invariant(JSON.stringify(actual) === JSON.stringify(expected), message);
}

function noFragments(fragments: ReservationFragmentCounts) {
  return fragments.allocations === 0
    && fragments.audits === 0
    && fragments.bookings === 0
    && fragments.idempotencyRecords === 0
    && fragments.series === 0;
}

function oneMutation(fragments: ReservationFragmentCounts) {
  return fragments.allocations === 1
    && fragments.audits === 1
    && fragments.bookings === 1
    && fragments.idempotencyRecords === 1
    && fragments.series === 0;
}

function oneSeriesMutation(fragments: ReservationFragmentCounts) {
  return fragments.allocations === 1
    && fragments.audits === 1
    && fragments.bookings === 1
    && fragments.idempotencyRecords === 1
    && fragments.series === 1;
}

function transientCodes(dialect: ReservationDatabaseDialect) {
  if (dialect === "postgres") {
    return new Set(["40001", "40P01", "55P03"]);
  }
  if (dialect === "mysql") {
    return new Set(["ER_LOCK_DEADLOCK", "ER_LOCK_WAIT_TIMEOUT", "1205", "1213"]);
  }
  return new Set(["SQLITE_BUSY", "SQLITE_LOCKED"]);
}

function requireProcessEvidence(
  process: ReservationProcessEvidence,
  mode: ReservationDatabaseProcessMode,
  clients: number,
) {
  invariant(process.clientCount === clients, "Client process evidence is incomplete.");
  invariant(process.barrierParticipants === clients, "Barrier participation is incomplete.");
  invariant(process.readyClientCount === clients, "Ready participation is incomplete.");
  invariant(new Set(process.applicationProcessIds).size === process.applicationProcessIds.length, "Application process identifiers are duplicated.");
  if (mode === "INDEPENDENT_PROCESSES") {
    invariant(process.workerProcessIds.length === clients, "Independent clients did not use one worker per client.");
    invariant(new Set(process.workerProcessIds).size === clients, "Independent client workers are not distinct.");
    exact(process.applicationProcessIds, process.workerProcessIds, "Application and worker process identifiers differ.");
  } else {
    invariant(process.applicationProcessIds.length === 1, "SQLite used more than one application process.");
    invariant(process.workerProcessIds.length === 0, "SQLite contention used external workers.");
  }
}

function requireRetryAttempts(
  attempts: readonly ReservationRetryAttempt[],
  dialect: ReservationDatabaseDialect,
  successful: boolean,
) {
  invariant(
    attempts.length === 3,
    `Retry attempt evidence is incomplete: received ${attempts.length}.`,
  );
  const acceptedCodes = transientCodes(dialect);
  attempts.forEach((attempt, index) => {
    invariant(attempt.attempt === index + 1, "Retry attempt order is invalid.");
    invariant(attempt.phase === "BEFORE_COMMIT", "Retry failure was not observed before commit.");
    if (successful && index === 2) {
      invariant(attempt.transientCode === null, "Successful retry retained a transient failure.");
      invariant(oneSeriesMutation(attempt.completionFragments), "Successful retry completion evidence is incomplete.");
    } else {
      invariant(
        attempt.transientCode !== null
          && [...acceptedCodes].some((code) => attempt.transientCode?.startsWith(code)),
        "Retry used an unclassified dialect error.",
      );
      invariant(noFragments(attempt.completionFragments), "A failed retry attempt left fragments.");
    }
  });
}

const canonicalGuardOrder = [
  "canonical-a:2026-07-20",
  "canonical-a:2026-07-21",
  "canonical-b:2026-07-20",
  "canonical-b:2026-07-21",
] as const;

const tenantFamilies = [
  "ALLOCATION",
  "BOOKING",
  "GUARD",
  "OCCURRENCE",
  "OFFERING",
  "OVERRIDE",
  "REQUIREMENT",
  "RESOURCE",
  "SCHEDULE",
  "SERIES",
  "WAITLIST_RELATION",
] as const;

type MigrationObjects = Readonly<{
  checks?: readonly string[];
  foreignKeys?: readonly string[];
  indexes?: readonly string[];
  tables: readonly string[];
  uniques?: readonly string[];
}>;

const migrationObjects: Readonly<Record<string, MigrationObjects>> = {
  "0000000000001": { tables: ["compatibility_proof"] },
  "0000000000002": {
    tables: ["protocol_protection_guard", "protocol_record"],
    indexes: [
      "protocol_record_expires_at_idx", "protocol_record_grant_id_idx",
    ],
    uniques: [
      "protocol_record_model_uid_key_uq",
      "protocol_record_model_user_code_key_uq",
    ],
  },
  "0000000000003": {
    tables: [
      "organization", "principal", "principal_system_role", "scope_node",
      "scope_ancestry", "membership", "membership_scope_assignment",
      "resource", "resource_scope_assignment", "resource_pool",
      "resource_pool_membership", "service", "service_offering",
      "policy_assignment",
    ],
    indexes: [
      "ix_ancestry_ancestor", "ix_ancestry_descendant",
      "ix_membership_principal", "ix_membership_scope", "ix_offering_scope",
      "ix_offering_service", "ix_policy_owner", "ix_pool_resource",
      "ix_resource_primary_scope", "ix_resource_scope", "ix_scope_parent",
    ],
    foreignKeys: [
      "fk_ancestry_ancestor", "fk_ancestry_descendant", "fk_ancestry_org",
      "fk_member_scope_member", "fk_member_scope_org",
      "fk_member_scope_scope", "fk_membership_org",
      "fk_membership_principal", "fk_offering_org", "fk_offering_scope",
      "fk_offering_service", "fk_policy_org", "fk_pool_member_org",
      "fk_pool_member_pool", "fk_pool_member_resource", "fk_pool_org",
      "fk_resource_org", "fk_resource_scope", "fk_resource_scope_org",
      "fk_resource_scope_resource", "fk_resource_scope_scope",
      "fk_scope_org", "fk_scope_parent", "fk_service_org",
      "fk_system_role_principal",
    ],
    checks: [
      "ck_ancestry_depth", "ck_membership_state", "ck_offering_inventory",
      "ck_offering_state", "ck_org_state", "ck_policy_owner",
      "ck_policy_value", "ck_pool_state", "ck_principal_kind",
      "ck_resource_capacity", "ck_resource_state", "ck_scope_kind",
      "ck_scope_parent", "ck_scope_state", "ck_service_state",
      "ck_system_role",
    ],
  },
  "0000000000004": {
    tables: ["audit_entry", "idempotency_record"],
    indexes: ["ix_audit_time", "ix_idempotency_expiry"],
    foreignKeys: [
      "fk_audit_actor", "fk_audit_org", "fk_idempotency_org",
      "fk_idempotency_principal",
    ],
    uniques: ["uq_idempotency_scope"],
    checks: ["ck_idempotency_status"],
  },
  "0000000000005": {
    tables: [
      "schedule_rule", "schedule_exception", "booking",
      "booking_allocation", "inventory_guard",
    ],
    indexes: [
      "ix_allocation_overlap", "ix_booking_offering_time",
      "ix_exception_owner_date",
    ],
    foreignKeys: [
      "fk_allocation_booking", "fk_allocation_org",
      "fk_booking_cancel_actor", "fk_booking_complete_actor",
      "fk_booking_creator", "fk_booking_offering", "fk_booking_org",
      "fk_booking_scope", "fk_inventory_guard_org",
      "fk_schedule_exception_org", "fk_schedule_exception_rule",
      "fk_schedule_rule_org",
    ],
    checks: [
      "ck_allocation_quantity", "ck_allocation_range",
      "ck_allocation_target_kind", "ck_booking_party_size",
      "ck_booking_range", "ck_booking_status", "ck_exception_owner_kind",
      "ck_guard_target_kind", "ck_schedule_buffers", "ck_schedule_duration",
      "ck_schedule_duration_kind", "ck_schedule_increment",
      "ck_schedule_owner_kind",
    ],
  },
  "0000000000006": {
    tables: ["occurrence"],
    indexes: ["ix_occurrence_offering_start"],
    foreignKeys: [
      "fk_occurrence_offering", "fk_occurrence_org", "fk_occurrence_scope",
    ],
    checks: [
      "ck_occurrence_capacity", "ck_occurrence_capacity_state",
      "ck_occurrence_range", "ck_occurrence_state",
    ],
  },
  "0000000000007": {
    tables: [
      "resource_requirement", "resource_requirement_eligibility",
      "offering_assignment_policy",
    ],
    indexes: ["ix_requirement_eligible_res", "ix_requirement_offering"],
    foreignKeys: [
      "fk_allocation_requirement", "fk_assignment_policy_offering",
      "fk_assignment_policy_org", "fk_requirement_eligible_org",
      "fk_requirement_eligible_req", "fk_requirement_eligible_res",
      "fk_requirement_offering", "fk_requirement_org", "fk_requirement_pool",
      "fk_requirement_resource",
    ],
    checks: [
      "ck_assignment_policy_value", "ck_requirement_count",
      "ck_requirement_deferred", "ck_requirement_state",
      "ck_requirement_target", "ck_requirement_target_kind",
      "ck_requirement_units",
    ],
  },
  "0000000000008": {
    tables: ["booking_series", "booking_occurrence_override"],
    indexes: ["ix_booking_series_recurrence", "ix_series_offering"],
    foreignKeys: [
      "fk_booking_series", "fk_series_creator", "fk_series_offering",
      "fk_series_org", "fk_series_override_org", "fk_series_override_series",
      "fk_series_scope",
    ],
    uniques: ["uq_series_override_recurrence"],
    checks: [
      "ck_series_duration", "ck_series_override_kind",
      "ck_series_override_value",
    ],
  },
  "0000000000009": {
    tables: ["waitlist_entry"],
    indexes: ["ix_waitlist_occurrence_fifo", "ix_waitlist_ondemand_fifo"],
    foreignKeys: [
      "fk_waitlist_creator", "fk_waitlist_occurrence",
      "fk_waitlist_offering", "fk_waitlist_org", "fk_waitlist_scope",
      "fk_waitlist_series",
    ],
    uniques: ["uq_waitlist_claim"],
    checks: [
      "ck_waitlist_claim", "ck_waitlist_eligibility", "ck_waitlist_offer",
      "ck_waitlist_policy", "ck_waitlist_quantity", "ck_waitlist_series_pair",
      "ck_waitlist_state", "ck_waitlist_target", "ck_waitlist_target_kind",
    ],
  },
  "0000000000010": {
    tables: [],
    foreignKeys: [
      "fk_offering_owner_principal", "fk_resource_owner_principal",
    ],
    checks: [
      "ck_offering_owner", "ck_offering_visibility", "ck_resource_owner",
    ],
  },
};

function migrationOrdinals(dialect: ReservationDatabaseDialect) {
  return dialect === "sqlite"
    ? [
        "0000000000001", "0000000000002", "0000000000003",
        "0000000000004", "0000000000005", "0000000000006",
        "0000000000007", "0000000000008", "0000000000009",
        "0000000000010",
      ]
    : [
        "0000000000001", "0000000000003", "0000000000004",
        "0000000000005", "0000000000006", "0000000000007",
        "0000000000008", "0000000000009", "0000000000010",
      ];
}

function expectedMigrationObjects(history: readonly string[]) {
  const combined = history.map((ordinal) => migrationObjects[ordinal]);
  invariant(combined.every(Boolean), "A migration expectation is missing.");
  return {
    checks: combined.flatMap((value) => value?.checks ?? []).sort(),
    foreignKeys: combined.flatMap((value) => value?.foreignKeys ?? []).sort(),
    history: [...history],
    indexes: combined.flatMap((value) => value?.indexes ?? []).sort(),
    tables: combined.flatMap((value) => value?.tables ?? []).sort(),
    uniques: combined.flatMap((value) => value?.uniques ?? []).sort(),
  } satisfies ReservationMigrationObjectSet;
}

function expectedMigrationSnapshots(dialect: ReservationDatabaseDialect) {
  const ordinals = migrationOrdinals(dialect);
  const snapshots: Array<Readonly<{
    direction: "DOWN" | "UP";
    expected: ReservationMigrationObjectSet;
    label: string;
    stageTwoReverse: boolean;
  }>> = [];
  for (let index = 0; index < ordinals.length; index += 1) {
    const ordinal = ordinals[index]!;
    snapshots.push({
      direction: "UP",
      expected: expectedMigrationObjects(ordinals.slice(0, index + 1)),
      label: `up-${ordinal}`,
      stageTwoReverse: false,
    });
  }
  for (let index = ordinals.length - 1; index >= 0; index -= 1) {
    const ordinal = ordinals[index]!;
    snapshots.push({
      direction: "DOWN",
      expected: expectedMigrationObjects(ordinals.slice(0, index)),
      label: `down-${ordinal}`,
      stageTwoReverse: Number(ordinal) >= 5,
    });
  }
  return snapshots;
}

export function createReservationEngineContractCases(
  harness: ReservationEngineContractHarness,
): readonly ReservationEngineContractCase[] {
  invariant(harness.name.trim().length > 0, "Reservation matrix name is required.");
  invariant(["mysql", "postgres", "sqlite"].includes(harness.dialect), "Reservation matrix dialect is invalid.");
  invariant(
    harness.processMode === "INDEPENDENT_PROCESSES"
      || harness.processMode === "SINGLE_PROCESS",
    "Reservation matrix process mode is invalid.",
  );
  invariant(
    (harness.dialect === "sqlite") === (harness.processMode === "SINGLE_PROCESS"),
    "Reservation matrix process mode does not match the dialect.",
  );
  invariant(
    (harness.dialect === "postgres" && harness.namespaceMode === "postgres-schema")
      || (harness.dialect === "mysql" && (
        harness.namespaceMode === "mysql-database"
        || harness.namespaceMode === "mysql-prefix"
      ))
      || (harness.dialect === "sqlite" && harness.namespaceMode === "sqlite-prefix"),
    "Reservation namespace mode does not match the dialect.",
  );

  const cases: ReservationEngineContractCase[] = [
    {
      name: `${harness.name}: finite occurrence contention does not overbook`,
      run: async () => {
        const result = await harness.finiteOccurrenceContention();
        invariant(result.clientCount === 10, "Finite contention did not use ten clients.");
        const expectedWinners = Math.min(result.clientCount, result.availableBefore);
        requireProcessEvidence(result.process, harness.processMode, result.clientCount);
        invariant(
          result.winnerBookingIds.length === expectedWinners,
          `Finite winner count is invalid: expected ${expectedWinners}, received ${result.winnerBookingIds.length}; losers ${result.loserCodes.join(",")}.`,
        );
        invariant(result.bookingCount === expectedWinners, "Finite winners lack bookings.");
        invariant(result.allocationsPerWinner >= 0 && Number.isSafeInteger(result.allocationsPerWinner), "Finite allocation shape is invalid.");
        invariant(result.allocationCount === result.allocationsPerWinner * expectedWinners, "Finite allocation count is invalid.");
        exact([...result.linkedWinnerBookingIds].sort(), [...result.winnerBookingIds].sort(), "Finite winners lack occurrence linkage.");
        invariant(result.committedQuantity === expectedWinners, "Finite committed quantity is invalid.");
        invariant(result.reservedQuantity === expectedWinners, "Finite counter is invalid.");
        invariant(result.loserCodes.length === result.clientCount - expectedWinners, "Finite loser count is invalid.");
        invariant(result.loserCodes.every((code) => code === "INVENTORY_CAPACITY_CONFLICT"), "Finite loser code is unstable.");
      },
    },
    {
      name: `${harness.name}: on-demand contention does not overbook`,
      run: async () => {
        const result = await harness.onDemandContention();
        invariant(result.clientCount === 10, "On-demand contention did not use ten clients.");
        const expectedWinners = Math.min(result.clientCount, result.availableBefore);
        requireProcessEvidence(result.process, harness.processMode, result.clientCount);
        invariant(result.winnerBookingIds.length === expectedWinners, "On-demand winner count is invalid.");
        invariant(result.bookingCount === expectedWinners, "On-demand winners lack bookings.");
        invariant(result.allocationCount === expectedWinners, "On-demand winners lack allocations.");
        invariant(result.activeQuantity === expectedWinners, "On-demand active quantity is invalid.");
        invariant(result.loserCodes.length === result.clientCount - expectedWinners, "On-demand loser count is invalid.");
        invariant(result.loserCodes.every((code) => code === "INVENTORY_CAPACITY_CONFLICT"), "On-demand loser code is unstable.");
      },
    },
    {
      name: `${harness.name}: effective overlaps use half-open boundaries and buffers`,
      run: async () => {
        const result = await harness.boundaryAndBufferOverlap();
        requireProcessEvidence(result.process, harness.processMode, 4);
        invariant(result.acceptedBookingIds.includes(result.boundaryBookingId), "A half-open boundary was rejected.");
        invariant(result.overlappingCode === "INVENTORY_CAPACITY_CONFLICT", "An overlap returned another error.");
        invariant(result.bufferOverlapCode === "INVENTORY_CAPACITY_CONFLICT", "A buffer overlap returned another error.");
        invariant(noFragments(result.overlappingFragments), "An overlap left fragments.");
        invariant(noFragments(result.bufferOverlapFragments), "A buffer overlap left fragments.");
      },
    },
    {
      name: `${harness.name}: multi-resource and multi-date guards are canonical`,
      run: async () => {
        const result = await harness.canonicalGuardOrdering();
        requireProcessEvidence(result.process, harness.processMode, 2);
        invariant(JSON.stringify(result.firstInputOrder) !== JSON.stringify(result.secondInputOrder), "Canonical guard inputs used the same order.");
        exact(result.firstOrder, canonicalGuardOrder, "The first guard set is incomplete or unordered.");
        exact(result.secondOrder, canonicalGuardOrder, "The second guard set is incomplete or unordered.");
        invariant(noFragments(result.partialFragments), "Canonical contention left a partial mutation.");
      },
    },
    {
      name: `${harness.name}: transient contention retries the complete mutation`,
      run: async () => {
        const result = await harness.transientRetry();
        requireRetryAttempts(result.attempts, harness.dialect, true);
        invariant(oneSeriesMutation(result.fragments), "Transient retry did not leave one logical series mutation.");
      },
    },
    {
      name: `${harness.name}: retry exhaustion returns stable contention`,
      run: async () => {
        const result = await harness.retryExhaustion();
        invariant(
          result.errorCode === "INVENTORY_CONTENTION",
          `Retry exhaustion returned another error: ${result.errorCode}.`,
        );
        requireRetryAttempts(result.attempts, harness.dialect, false);
        invariant(result.retryable, "Retry exhaustion omitted its retry hint.");
        invariant(noFragments(result.fragments), "Retry exhaustion committed fragments.");
      },
    },
    {
      name: `${harness.name}: concurrent idempotency returns one stored outcome`,
      run: async () => {
        const result = await harness.concurrentIdempotency();
        requireProcessEvidence(result.process, harness.processMode, 2);
        invariant(new Set(result.idempotencyKeys).size === 1, "Concurrent callers used different idempotency keys.");
        invariant(new Set(result.fingerprints).size === 1, "Concurrent callers used different request fingerprints.");
        invariant(result.callerOutcomes.length === 2, "An idempotent caller lacks an outcome.");
        invariant(result.callerOutcomes.every((outcome) => outcome === result.persistedOutcome), "Idempotent outcomes differ from the stored outcome.");
        invariant(result.executionCount === 1, "Concurrent idempotency executed twice.");
        invariant(oneMutation(result.fragments), "Concurrent idempotency left another mutation count.");
      },
    },
    {
      name: `${harness.name}: termination before commit rolls back and releases locks`,
      run: async () => {
        const result = await harness.interruptionBeforeCommit();
        invariant(result.workerProcessId !== result.parentProcessId, "Interruption did not use a child process.");
        invariant(result.readyCount === 1 && result.readyPhase === "BEFORE_COMMIT", "The child did not stop before commit.");
        invariant(result.killed && result.exitSignal === "SIGKILL", "The pre-commit child was not terminated with SIGKILL.");
        invariant(result.lockReleased, "Termination before commit retained a lock.");
        invariant(result.reservedQuantity === 0, "Termination before commit changed the counter.");
        invariant(noFragments(result.fragments), "Termination before commit left fragments.");
      },
    },
    {
      name: `${harness.name}: termination after commit replays without another mutation`,
      run: async () => {
        const result = await harness.interruptionAfterCommit();
        invariant(result.workerProcessId !== result.parentProcessId, "Interruption did not use a child process.");
        invariant(result.readyCount === 1 && result.readyPhase === "AFTER_COMMIT", "The child did not stop after commit.");
        invariant(result.killed && result.exitSignal === "SIGKILL", "The post-commit child was not terminated with SIGKILL.");
        invariant(result.replayedOutcome === result.persistedOutcome, "Termination after commit did not replay the stored outcome.");
        invariant(result.reservedQuantity === 1, "Termination after commit changed capacity twice.");
        invariant(oneMutation(result.fragments), "Termination after commit left another mutation count.");
      },
    },
    {
      name: `${harness.name}: expired holds stop consuming database-time capacity`,
      run: async () => {
        const result = await harness.expiredHoldExclusion();
        invariant(Date.parse(result.expiredHoldExpiresInstant) < Date.parse(result.databaseInstant), "The hold was not expired at database time.");
        invariant(result.expiredHoldStatus === "HOLD", "Expired hold state is invalid.");
        invariant(result.replacementStatus === "CONFIRMED", "Expired hold replacement did not commit.");
        invariant(result.expiredHoldAllocationBookingId === result.expiredHoldBookingId, "Expired hold allocation linkage is invalid.");
        invariant(result.replacementAllocationBookingId === result.replacementBookingId, "Replacement allocation linkage is invalid.");
        invariant(result.activeQuantity === 1, "Expired hold still consumes capacity.");
      },
    },
    {
      name: `${harness.name}: cancellation, reschedule, and quantity changes preserve capacity`,
      run: async () => {
        const result = await harness.competingTransitions();
        requireProcessEvidence(result.process, harness.processMode, 3);
        exact(result.operations.map(({ kind }) => kind).sort(), ["CANCEL", "PARTY_SIZE", "RESCHEDULE"], "A competing transition is missing.");
        invariant(result.operations.every((operation) => operation.committed || operation.oldStatePreservedOnFailure), "A failed transition changed old state.");
        invariant(
          result.operations.some((operation) => operation.committed),
          `No competing transition committed: ${JSON.stringify(result.operations)}.`,
        );
        invariant(result.operations.some((operation) => !operation.committed), "No competing transition exercised rollback.");
        invariant(result.operations.every((operation) => (
          operation.committed
          || (
            operation.stateAfter === operation.stateBefore
            && operation.code !== null
            && ["INVENTORY_CAPACITY_CONFLICT", "TENANT_RECORD_NOT_FOUND"].includes(operation.code)
          )
        )), "A losing transition lacks stable state and error evidence.");
        invariant(result.minimumObservedCounter >= 0, "A transition made the counter negative.");
        invariant(result.activeQuantity <= result.capacity, "Transitions exceeded capacity.");
        invariant(result.counterQuantity === result.activeQuantity, "The occurrence counter differs from active quantity.");
        invariant(result.promotionJobCount === 0, "Stage 2 executed waitlist promotion.");
      },
    },
    {
      name: `${harness.name}: a series conflict rolls back every member`,
      run: async () => {
        const result = await harness.atomicSeriesConflict();
        requireProcessEvidence(result.process, harness.processMode, 2);
        invariant(
          result.stableConflictCode === "INVENTORY_CAPACITY_CONFLICT",
          `Series conflict returned another error: ${result.stableConflictCode}.`,
        );
        invariant(noFragments(result.fragments), "Series conflict left fragments.");
        exact(result.occurrenceReservedQuantities, [0, 2, 0], "Series rollback changed counters.");
      },
    },
    {
      name: `${harness.name}: the configured maximum series persists atomically`,
      run: async () => {
        const result = await harness.maximumSeriesPersistence();
        invariant(result.seriesCount === 1, "Maximum series row is missing.");
        invariant(result.occurrenceCount === 366, "Maximum series occurrence count is incomplete.");
        invariant(result.bookingCount === 366, "Maximum series booking count is incomplete.");
        invariant(result.distinctRecurrenceCount === 366, "Maximum series recurrence identifiers are incomplete.");
        invariant(result.bookingOccurrenceLinkCount === 366, "Maximum series occurrence linkage is incomplete.");
        invariant(result.allocationCount === 366, "Maximum series allocations are incomplete.");
        invariant(result.occurrenceCounterQuantity === 366, "Maximum series counters are incomplete.");
        invariant(result.auditCount === 1 && result.idempotencyCount === 1, "Maximum series logical mutation evidence is incomplete.");
        invariant(result.conflictCode === "INVENTORY_CAPACITY_CONFLICT", "Maximum series conflict returned another error.");
        invariant(noFragments(result.conflictFragments), "Maximum series conflict left fragments.");
        exact(result.conflictCounterQuantitiesAfter, result.conflictCounterQuantitiesBefore, "Maximum series conflict changed counters.");
      },
    },
    {
      name: `${harness.name}: unrelated inventory can progress independently`,
      run: async () => {
        const result = await harness.unrelatedResourceProgress();
        requireProcessEvidence(result.process, harness.processMode, 3);
        invariant(
          result.releaseDelayMilliseconds > 0
            && result.unrelatedReadMilliseconds >= 0
            && result.unrelatedWriteMilliseconds >= 0,
          "CC-12 timing evidence is invalid.",
        );
        invariant(new Set(result.distinctGuardIds).size >= 2, "CC-12 did not use distinct guards.");
        invariant(result.hotResourceBlockedBeforeRelease, "The hot resource did not contend.");
        invariant(result.sameResourceWriteBlockedBeforeRelease, "A same-resource write bypassed the guard.");
        invariant(result.unrelatedReadBeforeRelease, "Unrelated reads were starved.");
        invariant(result.unrelatedReadMilliseconds < result.releaseDelayMilliseconds, "Unrelated reads exceeded the release bound.");
        invariant(result.blockedResourceCommitted && result.unrelatedWriteEventuallyCommitted, "CC-12 writes did not finish.");
        if (harness.processMode === "INDEPENDENT_PROCESSES") {
          invariant(result.unrelatedWriteBeforeRelease, "Unrelated inventory was serialized behind another guard.");
          invariant(result.unrelatedWriteMilliseconds < result.releaseDelayMilliseconds, "Unrelated writes exceeded the release bound.");
        }
      },
    },
    {
      name: `${harness.name}: tenant identifiers do not cross inventory families`,
      run: async () => {
        const result = await harness.tenantIsolation();
        exact(result.attempts.map(({ family }) => family).sort(), [...tenantFamilies].sort(), "Tenant isolation family coverage is incomplete.");
        invariant(new Set(result.attempts.map(({ identifier }) => identifier)).size === 1, "Tenant isolation did not reuse the same identifiers.");
        invariant(result.attempts.every((attempt) => (
          attempt.requestedOrganizationId !== attempt.storedOrganizationId
          && attempt.sourceMarker !== attempt.foreignMarker
          && !attempt.visible
          && attempt.stableErrorCode === "TENANT_RECORD_NOT_FOUND"
        )), "A tenant-owned reservation relation crossed organizations.");
      },
    },
    {
      name: `${harness.name}: migrations reverse exactly while preserving host state`,
      run: async () => {
        const result = await harness.migrationReversal();
        const expected = expectedMigrationSnapshots(harness.dialect);
        invariant(result.snapshots.length === expected.length, "Migration boundary evidence is incomplete.");
        for (const [index, snapshot] of result.snapshots.entries()) {
          const expectedSnapshot = expected[index]!;
          invariant(snapshot.label === expectedSnapshot.label, "Migration snapshot order is invalid.");
          invariant(snapshot.direction === expectedSnapshot.direction, "Migration snapshot direction is invalid.");
          invariant(snapshot.stageTwoReverse === expectedSnapshot.stageTwoReverse, "Stage 2 reverse marker is invalid.");
          const lastSnapshot = index === expected.length - 1;
          const expectedNamespaceExists = harness.namespaceMode === "postgres-schema"
            ? !lastSnapshot
            : true;
          invariant(snapshot.namespaceExists === expectedNamespaceExists, "Migration namespace lifecycle is invalid.");
          exact(
            snapshot.actual,
            expectedSnapshot.expected,
            `Migration objects differ at ${snapshot.label}. Expected ${JSON.stringify(expectedSnapshot.expected)} but received ${JSON.stringify(snapshot.actual)}.`,
          );
        }
        const final = result.snapshots.at(-1);
        invariant(final !== undefined, "Final migration snapshot is missing.");
        exact(final.actual.history, [], "Complete reverse retained migration history.");
        exact(final.actual.tables, [], "Complete reverse retained owned tables.");
        invariant(result.hostMarkerActual === "reserbase-stage-2-host-marker", "Migration reversal removed host state.");
        invariant(
          result.finalNamespaceExists === (harness.namespaceMode !== "postgres-schema"),
          "Final migration namespace lifecycle is invalid.",
        );
      },
    },
  ];
  return Object.freeze(cases.map((entry) => Object.freeze(entry)));
}
