import { projectBookingSeriesCalendar } from "../caldav/calendar-series-projection.js";
import { createHash, randomUUID } from "node:crypto";
import { types as utilTypes } from "node:util";

import {
  createAuditAppendInput,
  createApplicationResult,
  createBookingSeriesReplacementInput,
  createIdempotencyClaimInput,
  createOrganizationOperationScope,
  createWeeklyBookingSeriesPlan,
  requireCreatedBookingSeriesPlan,
  requireIdentifier,
  requireTrustedOrganizationId,
  startBooking,
  type Booking,
  type BookingCommandSourceSnapshot,
  type BookingSeriesPlan,
  type BookingSeriesReplacementInput,
  type BookingStartInput,
  type StoredIdempotencyOutcome,
  type TrustedOrganizationContext,
} from "@reserbase/core";
import {
  createTypeOrmAuditRepository,
  createTypeOrmBookingCommandSourceRepository,
  createTypeOrmBookingSeriesRepository,
  createTypeOrmIdempotencyRepository,
  createTypeOrmOutboxRepository,
  expireFixedOccurrenceHoldsInTransaction,
  prepareTypeOrmBookingSeriesCreate,
  readDatabaseTime,
  retryInventoryTransaction,
  runTypeOrmBookingSeriesTransaction,
  type InventoryRetryOptions,
  type TypeOrmBookingSeriesRepository,
  type TypeOrmBookingSeriesRepositoryOptions,
} from "@reserbase/typeorm";
import { In, type DataSource, type EntityManager } from "typeorm";

import { reclaimFixedBookingHolds } from "./fixed-hold-reclamation.js";
import { createAuditService } from "../audit/audit-service.js";
import {
  preparePublicBookingExtension,
  preparePublicBookingStartInput,
  preparePublicOperationalAllocations,
  requireExpectedOccurrenceInterval,
  requirePublicOfferingSchedule,
  type PublicBookingCreationPreparation,
} from "./booking-service.js";
import { createIdempotencyService } from "../idempotency/idempotency-service.js";
import { tenantRecordNotFound } from "../operations/operation-service-support.js";
import {
  createPublicBookingSeriesCreateCommand,
  createPublicBookingSeriesForwardSplitCommand,
  createPublicBookingSeriesOccurrenceEditCommand,
  createPublicBookingSeriesWholeEditCommand,
  type PublicBookingSeriesCreateCommand,
  type PublicBookingSeriesForwardSplitCommand,
  type PublicBookingSeriesOccurrenceEditCommand,
  type PublicBookingSeriesWholeEditCommand,
} from "../operations/commands/booking-series-command.js";
import { appendBookingInventoryReleaseRequests } from "../waitlist/promotion-outbox.js";

export interface BookingSeriesCreateInput {
  readonly auditEntryId: string;
  readonly idempotencyKey: string;
  readonly series: BookingSeriesPlan;
  readonly bookings: readonly BookingStartInput[];
}

export interface BookingSeriesOccurrenceEditInput {
  readonly auditEntryId: string;
  readonly bookingSeriesId: string;
  readonly changedInstant: string;
  readonly idempotencyKey: string;
  readonly occurrenceAuditEntryId: string;
  readonly overrideId: string;
  readonly recurrenceId: string;
  readonly replacement: BookingSeriesReplacementInput | null;
}

export interface BookingSeriesForwardEditInput {
  readonly auditEntryId: string;
  readonly bookingSeriesId: string;
  readonly idempotencyKey: string;
  readonly newBookingSeriesId: string;
  readonly occurrenceAuditEntryId: string;
  readonly overrideId: string;
  readonly recurrenceId: string;
}

export interface BookingSeriesWholeEditInput {
  readonly auditEntryId: string;
  readonly bookingSeriesId: string;
  readonly changedInstant: string;
  readonly durationMinutes: number;
  readonly idempotencyKey: string;
  readonly replacements: readonly BookingSeriesReplacementInput[];
}

export interface BookingSeriesService {
  createPublic(
    context: TrustedOrganizationContext,
    input: PublicBookingSeriesCreateCommand,
  ): Promise<StoredIdempotencyOutcome>;
  editOccurrencePublic(context: TrustedOrganizationContext, input: PublicBookingSeriesOccurrenceEditCommand): Promise<StoredIdempotencyOutcome>;
  splitForwardPublic(context: TrustedOrganizationContext, input: PublicBookingSeriesForwardSplitCommand): Promise<StoredIdempotencyOutcome>;
  editWholePublic(context: TrustedOrganizationContext, input: PublicBookingSeriesWholeEditCommand): Promise<StoredIdempotencyOutcome>;
  create(
    context: TrustedOrganizationContext,
    input: BookingSeriesCreateInput,
  ): Promise<StoredIdempotencyOutcome>;
  editOccurrence(
    context: TrustedOrganizationContext,
    input: BookingSeriesOccurrenceEditInput,
  ): Promise<StoredIdempotencyOutcome>;
  editForward(
    context: TrustedOrganizationContext,
    input: BookingSeriesForwardEditInput,
  ): Promise<StoredIdempotencyOutcome>;
  editWhole(
    context: TrustedOrganizationContext,
    input: BookingSeriesWholeEditInput,
  ): Promise<StoredIdempotencyOutcome>;
}

export type BookingSeriesTransactionProbe = (
  input: Readonly<{ attempt: number; phase: "BEFORE_COMMIT" }>,
) => Promise<void>;

type MutationPlan = Readonly<{
  action: string;
  auditEntryId: string;
  bookingSeriesId: string;
  creating?: boolean;
  idempotencyKey: string;
  operation: string;
  requestValue: unknown;
  occurrenceAudit?: Readonly<{
    action: string;
    auditEntryId: string;
    overrideId: string;
    recurrenceId: string;
  }>;
  prepareRepositoryOptions?(
    manager: EntityManager,
  ): Promise<TypeOrmBookingSeriesRepositoryOptions>;
  run(
    repository: TypeOrmBookingSeriesRepository,
    manager: EntityManager,
  ): ReturnType<TypeOrmBookingSeriesRepository["create"]>;
}>;

interface StoredSeriesBookingRow {
  readonly bookingId: string;
  readonly status: string;
  readonly serviceOfferingId: string;
  readonly occurrenceId: string | null;
  readonly recurrenceId: string | null;
  readonly startAt: Date;
  readonly endAt: Date;
  readonly timeZone: string;
}

function canonicalJson(value: unknown): string {
  if (
    value === null
    || typeof value === "boolean"
    || typeof value === "number"
    || typeof value === "string"
  ) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (typeof value !== "object") {
    throw new TypeError("Booking series fingerprint value is invalid.");
  }
  const record = value as Readonly<Record<string, unknown>>;
  return `{${Object.keys(record).sort().map((key) => (
    `${JSON.stringify(key)}:${canonicalJson(record[key])}`
  )).join(",")}}`;
}

function digestValue(value: unknown) {
  return createHash("sha256")
    .update(canonicalJson(value), "utf8")
    .digest("hex");
}

function wholeEditRequestValue(
  input: BookingSeriesWholeEditInput,
  replacements: readonly BookingSeriesReplacementInput[],
) {
  const claim = {
    operationId: "bookingSeries.editWhole",
    key: input.idempotencyKey,
  };
  try {
    return createIdempotencyClaimInput({
      ...claim,
      requestValue: { ...input, replacements },
    }).requestValue;
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    // Preserve existing fingerprints for requests that fit the bounded JSON format.
    return createIdempotencyClaimInput({
      ...claim,
      requestValue: {
        ...input,
        replacements: { digest: digestValue(["booking-series-whole-edit-replacements", replacements]) },
      },
    }).requestValue;
  }
}

function snapshotSeriesBookings(
  value: readonly BookingStartInput[],
  expectedLength: number,
): readonly BookingStartInput[] {
  if (
    typeof value !== "object"
    || value === null
    || utilTypes.isProxy(value)
    || !Array.isArray(value)
  ) {
    throw new TypeError("Booking series members must be a plain data array.");
  }
  const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
  if (
    lengthDescriptor === undefined
    || !("value" in lengthDescriptor)
    || !Number.isSafeInteger(lengthDescriptor.value)
    || lengthDescriptor.value !== expectedLength
  ) {
    throw new TypeError("Booking series members have an invalid length.");
  }
  const expectedKeys = new Set<string>(["length"]);
  const snapshot: BookingStartInput[] = [];
  for (let index = 0; index < lengthDescriptor.value; index += 1) {
    const key = String(index);
    expectedKeys.add(key);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor)) {
      throw new TypeError(
        "Booking series members must contain data properties only.",
      );
    }
    snapshot.push(descriptor.value as BookingStartInput);
  }
  if (Reflect.ownKeys(value).some((key) => (
    typeof key !== "string" || !expectedKeys.has(key)
  ))) {
    throw new TypeError("Booking series members contain an unsafe property.");
  }
  return Object.freeze(snapshot);
}

function bookingStartInput(value: BookingStartInput): BookingStartInput {
  const booking = startBooking(value).booking;
  return Object.freeze({
    organizationId: booking.organizationId,
    bookingId: booking.bookingId,
    serviceOfferingId: booking.serviceOfferingId,
    scopeNodeId: booking.scopeNodeId,
    createdByPrincipalId: booking.createdByPrincipalId,
    occurrenceId: booking.occurrenceId,
    bookingSeriesId: booking.bookingSeriesId,
    recurrenceId: booking.recurrenceId,
    startInstant: booking.startInstant,
    endInstant: booking.endInstant,
    timeZone: booking.timeZone,
    partySize: booking.partySize,
    participantIds: booking.participantIds,
    policySnapshot: booking.policySnapshot,
    priceSnapshot: booking.priceSnapshot,
    unmetRequirements: booking.unmetRequirements,
    holdExpiresInstant: booking.holdExpiresInstant,
    externalIdentifiers: booking.externalIdentifiers,
    metadata: booking.metadata,
    createdInstant: booking.createdInstant,
    allocations: booking.allocations,
  });
}

function snapshotSeriesCreateInput(value: BookingSeriesCreateInput) {
  if (
    typeof value !== "object"
    || value === null
    || utilTypes.isProxy(value)
    || (
      Object.getPrototypeOf(value) !== Object.prototype
      && Object.getPrototypeOf(value) !== null
    )
  ) {
    throw new TypeError("Booking series create input must be a plain data record.");
  }
  const keys = ["auditEntryId", "idempotencyKey", "series", "bookings"] as const;
  const expectedKeys = new Set<string>(keys);
  if (Reflect.ownKeys(value).some((key) => (
    typeof key !== "string" || !expectedKeys.has(key)
  ))) {
    throw new TypeError("Booking series create input has invalid fields.");
  }
  const snapshot: Partial<Record<(typeof keys)[number], unknown>> = {};
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor)) {
      throw new TypeError(
        "Booking series create input must contain data properties only.",
      );
    }
    snapshot[key] = descriptor.value;
  }
  return Object.freeze(snapshot as unknown as BookingSeriesCreateInput);
}

function authenticateSeriesCreateInput(
  series: BookingSeriesPlan,
  bookings: readonly BookingStartInput[],
) {
  const authenticatedSeries = requireCreatedBookingSeriesPlan(series);
  const suppliedBookings = snapshotSeriesBookings(
    bookings,
    authenticatedSeries.occurrences.length,
  ).map(bookingStartInput);
  const bookingByRecurrence = new Map<string, BookingStartInput>();
  for (const booking of suppliedBookings) {
    if (
      booking.recurrenceId === null
      || bookingByRecurrence.has(booking.recurrenceId)
    ) {
      throw new TypeError(
        "Booking series members must match each planned recurrence exactly.",
      );
    }
    bookingByRecurrence.set(booking.recurrenceId, booking);
  }
  const authenticatedBookings = Object.freeze(
    authenticatedSeries.occurrences.map(({ recurrenceId }) => {
      const booking = bookingByRecurrence.get(recurrenceId);
      if (booking === undefined) {
        throw new TypeError(
          "Booking series members must match each planned recurrence exactly.",
        );
      }
      return booking;
    }),
  );
  return Object.freeze({
    bookings: authenticatedBookings,
    requestFingerprint: digestValue({
      bookings: authenticatedBookings,
      series: authenticatedSeries,
    }),
    series: authenticatedSeries,
  });
}

const storedOutcomeChunkLength = 4_096;
const storedOutcomeMaximumChunks = 64;

function requireStoredRecurrenceIdentifier(value: unknown) {
  if (
    typeof value !== "string"
    || value.length === 0
    || Array.from(value).length > 255
  ) {
    throw new TypeError("Stored recurrence identifier is invalid.");
  }
  return value;
}

function encodeIdentifierChunks(values: readonly string[]) {
  const encoded = Buffer.from(JSON.stringify(values), "utf8")
    .toString("base64url");
  const chunks: string[] = [];
  for (let index = 0; index < encoded.length; index += storedOutcomeChunkLength) {
    chunks.push(encoded.slice(index, index + storedOutcomeChunkLength));
  }
  if (chunks.length > storedOutcomeMaximumChunks) {
    throw new TypeError("Booking series outcome is too large to store.");
  }
  return Object.freeze(chunks);
}

function decodeIdentifierChunks(
  value: unknown,
  validate: (identifier: unknown) => string,
) {
  if (!Array.isArray(value) || value.length > storedOutcomeMaximumChunks) {
    throw new TypeError("Stored booking series identifier chunks are invalid.");
  }
  let encoded = "";
  for (const chunk of value) {
    if (
      typeof chunk !== "string"
      || chunk.length === 0
      || chunk.length > storedOutcomeChunkLength
      || !/^[A-Za-z\d_-]+$/.test(chunk)
    ) {
      throw new TypeError("Stored booking series identifier chunk is invalid.");
    }
    encoded += chunk;
  }
  try {
    const decoded = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8"),
    ) as unknown;
    if (!Array.isArray(decoded)) {
      throw new TypeError("Stored identifier payload is not an array.");
    }
    return Object.freeze(decoded.map(validate));
  } catch {
    throw new TypeError("Stored booking series identifier chunks are invalid.");
  }
}

function outcome(
  value: Awaited<ReturnType<TypeOrmBookingSeriesRepository["create"]>>,
  creating: boolean,
) {
  return createApplicationResult({
    category: creating ? "CREATED" : "VALUE",
    payload: Object.freeze({
      bookingSeriesId: value.bookingSeriesId,
      bookingIds: value.bookingIds,
      recurrenceIds: value.recurrenceIds,
    }),
  });
}

function storedOutcome(
  value: Awaited<ReturnType<TypeOrmBookingSeriesRepository["create"]>>,
  creating: boolean,
) {
  return createApplicationResult({
    category: creating ? "CREATED" : "VALUE",
    payload: Object.freeze({
      bookingSeriesId: value.bookingSeriesId,
      bookingCount: value.bookingIds.length,
      bookingIdChunks: encodeIdentifierChunks(value.bookingIds),
      bookingIdsDigest: digestValue(value.bookingIds),
      recurrenceCount: value.recurrenceIds.length,
      recurrenceIdChunks: encodeIdentifierChunks(value.recurrenceIds),
      recurrenceIdsDigest: digestValue(value.recurrenceIds),
    }),
  });
}

function replayOutcome(value: StoredIdempotencyOutcome) {
  if (
    typeof value.payload !== "object"
    || value.payload === null
    || Array.isArray(value.payload)
  ) {
    throw new TypeError("Stored booking series outcome is invalid.");
  }
  const body = value.payload as Readonly<Record<string, unknown>>;
  if (Array.isArray(body.bookingIds) && Array.isArray(body.recurrenceIds)) {
    return createApplicationResult({
      category: value.category,
      payload: Object.freeze({
        bookingSeriesId: requireIdentifier(body.bookingSeriesId),
        bookingIds: Object.freeze(body.bookingIds.map(requireIdentifier)),
        recurrenceIds: Object.freeze(
          body.recurrenceIds.map(requireStoredRecurrenceIdentifier),
        ),
      }),
    });
  }
  const bookingIds = decodeIdentifierChunks(
    body.bookingIdChunks,
    requireIdentifier,
  );
  const recurrenceIds = decodeIdentifierChunks(
    body.recurrenceIdChunks,
    requireStoredRecurrenceIdentifier,
  );
  if (
    !Number.isSafeInteger(body.bookingCount)
    || (body.bookingCount as number) < 0
    || !Number.isSafeInteger(body.recurrenceCount)
    || (body.recurrenceCount as number) < 0
    || bookingIds.length !== body.bookingCount
    || recurrenceIds.length !== body.recurrenceCount
    || digestValue(bookingIds) !== body.bookingIdsDigest
    || digestValue(recurrenceIds) !== body.recurrenceIdsDigest
  ) {
    throw new TypeError("Stored booking series outcome is invalid.");
  }
  return createApplicationResult({
    category: value.category,
    payload: Object.freeze({
      bookingSeriesId: requireIdentifier(body.bookingSeriesId),
      bookingIds,
      recurrenceIds,
    }),
  });
}

export function createBookingSeriesService(config: Readonly<{
  dataSource: DataSource;
  retryOptions?: InventoryRetryOptions;
  transactionProbe?: BookingSeriesTransactionProbe;
  calendarBasePath?: string;
  expiredHoldActorPrincipalId?: string;
  preparePublicCreation?: PublicBookingCreationPreparation;
}>): BookingSeriesService {
  if (
    typeof config !== "object"
    || config === null
    || typeof config.dataSource !== "object"
    || config.dataSource === null
    || !config.dataSource.isInitialized
    || (
      config.preparePublicCreation !== undefined
      && typeof config.preparePublicCreation !== "function"
    )
    || (
      config.transactionProbe !== undefined
      && typeof config.transactionProbe !== "function"
    )
  ) {
    throw new TypeError("Booking series service configuration is invalid.");
  }
  const dataSource = config.dataSource;
  const retryOptions = config.retryOptions ?? {};
  const transactionProbe = config.transactionProbe;
  const prepare = config.preparePublicCreation;
  const expiredHoldActorPrincipalId = config.expiredHoldActorPrincipalId === undefined
    ? undefined
    : requireIdentifier(config.expiredHoldActorPrincipalId);

  function expireTargetHolds(
    manager: EntityManager,
    context: TrustedOrganizationContext,
    source: BookingCommandSourceSnapshot,
    occurrenceId: string,
  ) {
    const actorPrincipalId = expiredHoldActorPrincipalId
      ?? (context.principal.kind === "principal" ? context.principal.principalId : undefined);
    if (actorPrincipalId === undefined) {
      throw new TypeError("Booking series expiry requires a principal.");
    }
    return expireFixedOccurrenceHoldsInTransaction(dataSource, manager, {
      organizationId: context.organizationId,
      serviceOfferingId: source.offering.serviceOfferingId,
      occurrenceId,
      actorPrincipalId,
      now: new Date(source.databaseTime),
      requestId: context.requestId,
    });
  }

  function replacementPreparation(
    context: TrustedOrganizationContext,
    extensionData: PublicBookingSeriesCreateCommand["extensionData"],
    occurrenceId?: string,
    replacements?: readonly BookingSeriesReplacementInput[],
  ): MutationPlan["prepareRepositoryOptions"] {
    if (
      prepare === undefined && extensionData === undefined && occurrenceId === undefined
      && !replacements?.some(({ occurrenceId }) => occurrenceId !== null)
    ) {
      return undefined;
    }
    return async (manager) => ({
      async prepareReplacements(bookings: readonly Booking[]) {
        const extensions = [];
        const sourceRepository = createTypeOrmBookingCommandSourceRepository(dataSource, manager);
        const scope = createOrganizationOperationScope(context);
        for (const booking of bookings) {
          if (prepare === undefined && extensionData === undefined && occurrenceId === undefined) {
            continue;
          }
          const source = await sourceRepository.load(scope, {
            serviceOfferingId: booking.serviceOfferingId,
            occurrenceId: occurrenceId ?? null,
            requestedResourceIds: [],
          }, "existing-booking");
          extensions.push(await preparePublicBookingExtension({
            prepare,
            context,
            manager,
            offering: source.offering,
            extensionData,
            series: { memberCount: bookings.length, replacesBookingId: booking.bookingId },
          }));
          if (source.occurrence?.capacityState === "FINITE" && occurrenceId !== booking.occurrenceId) {
            await expireTargetHolds(manager, context, source, source.occurrence.occurrenceId);
          }
        }
        if (replacements !== undefined) {
          const quantityByOccurrence = new Map<string, number>();
          function addQuantity(id: string | null, quantity: number) {
            if (id !== null) {
              quantityByOccurrence.set(id, (quantityByOccurrence.get(id) ?? 0) + quantity);
            }
          }
          for (const [index, booking] of bookings.entries()) {
            addQuantity(booking.occurrenceId, -booking.partySize);
            addQuantity(replacements[index]!.occurrenceId, booking.partySize);
          }
          const targets = bookings.flatMap((booking, index) => {
            const replacement = replacements[index]!;
            return replacement.occurrenceId !== null
              && (quantityByOccurrence.get(replacement.occurrenceId) ?? 0) > 0
              ? [{ ...replacement, serviceOfferingId: booking.serviceOfferingId, scopeNodeId: booking.scopeNodeId }]
              : [];
          });
          if (context.principal.kind !== "principal") throw tenantRecordNotFound();
          await reclaimFixedBookingHolds(
            dataSource, manager, context, expiredHoldActorPrincipalId ?? context.principal.principalId, targets,
          );
        }
        return extensions;
      },
    });
  }

  const mutate = async (
    context: TrustedOrganizationContext,
    plan: MutationPlan,
  ) => {
    let attempt = 0;
    return retryInventoryTransaction(async () => {
      attempt += 1;
      return runTypeOrmBookingSeriesTransaction(dataSource, async (manager) => {
        const operationScope = createOrganizationOperationScope(context);
        const idempotency = createIdempotencyService({
          store: createTypeOrmIdempotencyRepository(dataSource, manager),
        });
        const claim = await idempotency.claim(operationScope, {
          operationId: plan.operation,
          key: plan.idempotencyKey,
          requestValue: plan.requestValue,
        });
        if (claim.state === "REPLAY") {
          return replayOutcome(claim.outcome);
        }
        const repositoryOptions = await plan.prepareRepositoryOptions?.(manager);
        const repository = createTypeOrmBookingSeriesRepository(
          dataSource,
          manager,
          {
            ...repositoryOptions,
            recordInventoryChange: (before, after) => appendBookingInventoryReleaseRequests(
              dataSource,
              manager,
              plan.auditEntryId,
              before,
              after,
            ),
          },
        );
        const persisted = await plan.run(repository, manager);
        if (config.calendarBasePath !== undefined) {
          await projectBookingSeriesCalendar({
            dataSource,
            manager,
            organizationId: context.organizationId,
            bookingSeriesIds: new Set([plan.bookingSeriesId, persisted.bookingSeriesId]),
            basePath: config.calendarBasePath,
          });
        }
        const audit = createAuditService({
          store: createTypeOrmAuditRepository(dataSource, manager),
        });
        await audit.append(context, createAuditAppendInput({
          auditEntryId: plan.auditEntryId,
          action: plan.action,
          target: { type: "booking_series", id: plan.bookingSeriesId },
          changeSummary: {
            resultingBookingSeriesId: persisted.bookingSeriesId,
            bookingCount: persisted.bookingIds.length,
            bookingIdsDigest: digestValue(persisted.bookingIds),
            recurrenceCount: persisted.recurrenceIds.length,
            recurrenceIdsDigest: digestValue(persisted.recurrenceIds),
          },
        }));
        await createTypeOrmOutboxRepository(dataSource, manager).append({
          schemaVersion: 1,
          eventId: plan.auditEntryId,
          eventType: plan.action,
          scope: { kind: "ORGANIZATION", organizationId: context.organizationId },
          aggregate: { type: "booking_series", id: persisted.bookingSeriesId },
          payload: {
            resultingBookingSeriesId: persisted.bookingSeriesId,
            bookingCount: persisted.bookingIds.length,
            bookingIdsDigest: digestValue(persisted.bookingIds),
            recurrenceCount: persisted.recurrenceIds.length,
            recurrenceIdsDigest: digestValue(persisted.recurrenceIds),
          },
          jobId: "delivery.booking-domain-event",
          attemptLimit: 8,
        });
        if (plan.occurrenceAudit !== undefined) {
          await audit.append(context, createAuditAppendInput({
            auditEntryId: plan.occurrenceAudit.auditEntryId,
            action: plan.occurrenceAudit.action,
            target: {
              type: "booking_occurrence_override",
              id: plan.occurrenceAudit.overrideId,
            },
            changeSummary: {
              bookingSeriesId: plan.bookingSeriesId,
              recurrenceId: plan.occurrenceAudit.recurrenceId,
            },
          }));
        }
        await idempotency.complete(
          operationScope,
          claim.claimId,
          storedOutcome(persisted, plan.creating ?? false),
        );
        await transactionProbe?.({ attempt, phase: "BEFORE_COMMIT" });
        return outcome(persisted, plan.creating ?? false);
      });
    }, retryOptions);
  };

  return Object.freeze<BookingSeriesService>({
    createPublic(context, suppliedInput) {
      const input = createPublicBookingSeriesCreateCommand(suppliedInput);
      const organizationId = requireTrustedOrganizationId(context);
      if (context.principal.kind !== "principal") {
        throw new TypeError("Booking series creation requires a principal.");
      }
      const principalId = context.principal.principalId;
      const bookingSeriesId = randomUUID();
      let prepared: Readonly<{
        series: BookingSeriesPlan;
        bookings: readonly BookingStartInput[];
        extensions: readonly Awaited<ReturnType<PublicBookingCreationPreparation>>[];
      }> | undefined;
      return mutate(context, {
        action: "booking_series.created",
        auditEntryId: randomUUID(),
        bookingSeriesId,
        creating: true,
        idempotencyKey: input.idempotencyKey,
        operation: "bookingSeries.create",
        requestValue: input,
        async prepareRepositoryOptions(manager) {
          const scope = createOrganizationOperationScope(context);
          const sourceRepository = createTypeOrmBookingCommandSourceRepository(
            dataSource,
            manager,
          );
          const source = await sourceRepository.load(scope, {
            serviceOfferingId: input.serviceOfferingId,
            occurrenceId: null,
            requestedResourceIds: Object.freeze(input.resourceSelections.flatMap(
              (selection) => selection.targetKind === "RESOURCE"
                ? [selection.targetId]
                : [],
            )),
          });
          const series = createWeeklyBookingSeriesPlan({
            organizationId,
            bookingSeriesId,
            serviceOfferingId: source.offering.serviceOfferingId,
            scopeNodeId: source.offering.scopeNodeId,
            createdByPrincipalId: principalId,
            firstLocalDate: input.firstLocalDate,
            localStartTime: input.localStartTime,
            durationMinutes: input.durationMinutes,
            timeZone: input.timeZone,
            rule: input.recurrence,
            exclusionRecurrenceIds: input.exclusionRecurrenceIds,
          });
          const fixedOccurrence = source.offering.inventoryMode
            === "FIXED_OCCURRENCE";
          if (
            (fixedOccurrence
              && input.occurrenceIds.length !== series.occurrences.length)
            || (!fixedOccurrence && input.occurrenceIds.length !== 0)
          ) {
            throw new TypeError(
              "Public series occurrence identifiers do not match its inventory mode.",
            );
          }
          const finiteOccurrenceIds = new Set<string>();
          const bookings: BookingStartInput[] = [];
          const extensions = [];
          for (const [index, occurrence] of series.occurrences.entries()) {
            const commandSource = fixedOccurrence
              ? Object.freeze({
                  ...await sourceRepository.load(scope, {
                    serviceOfferingId: input.serviceOfferingId,
                    occurrenceId: input.occurrenceIds[index]!,
                    requestedResourceIds: Object.freeze(
                      input.resourceSelections.flatMap((selection) => (
                        selection.targetKind === "RESOURCE"
                          ? [selection.targetId]
                          : []
                      )),
                    ),
                  }),
                  databaseTime: source.databaseTime,
                })
              : source;
            if (
              fixedOccurrence
              && (
                commandSource.occurrence === null
                || commandSource.occurrence.startInstant !== occurrence.startInstant
                || commandSource.occurrence.endInstant !== occurrence.endInstant
                || commandSource.occurrence.timeZone !== occurrence.timeZone
              )
            ) {
              throw new TypeError(
                "Public series occurrence does not match the recurrence plan.",
              );
            }
            if (commandSource.occurrence?.capacityState === "FINITE") {
              finiteOccurrenceIds.add(commandSource.occurrence.occurrenceId);
            }
            const base = preparePublicBookingStartInput(
              context,
              {
                serviceOfferingId: input.serviceOfferingId,
                requestedTime: fixedOccurrence
                  ? {
                      kind: "FIXED_OCCURRENCE",
                      occurrenceId: input.occurrenceIds[index]!,
                    }
                  : {
                      kind: "ON_DEMAND",
                      startInstant: occurrence.startInstant,
                      endInstant: occurrence.endInstant,
                      timeZone: occurrence.timeZone,
                    },
                partySize: input.partySize,
                participantIds: input.participantIds,
                resourceSelections: input.resourceSelections,
                idempotencyKey: input.idempotencyKey,
              },
              commandSource,
              randomUUID(),
            );
            const extension = await preparePublicBookingExtension({
              prepare,
              context,
              manager,
              offering: commandSource.offering,
              extensionData: input.extensionData,
              series: { memberCount: series.occurrences.length },
            });
            bookings.push(Object.freeze({
              ...base,
              externalIdentifiers: extension?.externalIdentifiers ?? base.externalIdentifiers,
              bookingSeriesId,
              recurrenceId: occurrence.recurrenceId,
            }));
            extensions.push(extension);
          }
          for (const occurrenceId of [...finiteOccurrenceIds].sort()) {
            await expireTargetHolds(manager, context, source, occurrenceId);
          }
          prepared = Object.freeze({ series, bookings, extensions });
          return prepareTypeOrmBookingSeriesCreate(
            dataSource,
            manager,
            organizationId,
            bookings,
            { deriveResourceTimeZones: true },
          );
        },
        async run(repository) {
          if (prepared === undefined) {
            throw new TypeError("Booking series command source was not prepared.");
          }
          const result = await repository.create(context, prepared);
          for (const [index, extension] of prepared.extensions.entries()) {
            await extension?.persist(prepared.bookings[index]!.bookingId);
          }
          return result;
        },
      });
    },

    editOccurrencePublic(context, suppliedInput) {
      const input = createPublicBookingSeriesOccurrenceEditCommand(suppliedInput);
      const organizationId = requireTrustedOrganizationId(context);
      const overrideId = randomUUID();
      return mutate(context, {
        action: "booking_series.occurrence.edited",
        auditEntryId: randomUUID(),
        bookingSeriesId: input.bookingSeriesId,
        idempotencyKey: input.idempotencyKey,
        operation: "bookingSeries.editOccurrence",
        requestValue: input,
        occurrenceAudit: {
          action: "booking_series.occurrence.override.recorded",
          auditEntryId: randomUUID(),
          overrideId,
          recurrenceId: input.selectedRecurrenceId,
        },
        async prepareRepositoryOptions(manager) {
          const prepare = replacementPreparation(
            context,
            input.extensionData,
            input.replacement?.kind === "FIXED_OCCURRENCE" ? input.replacement.occurrenceId : undefined,
          );
          return { ...await prepare?.(manager), deriveResourceTimeZones: true };
        },
        async run(repository, manager) {
          const current = await manager.getRepository<StoredSeriesBookingRow>(
            "ReserbaseBooking",
          ).findOneBy({
            organizationId,
            bookingSeriesId: input.bookingSeriesId,
            recurrenceId: input.selectedRecurrenceId,
            status: In(["HOLD", "PENDING", "CONFIRMED"]),
          } as never);
          if (current === null) {
            throw new TypeError("Booking series occurrence was not found.");
          }
          let replacement: BookingSeriesReplacementInput | null = null;
          if (input.replacement !== null) {
            const source = await createTypeOrmBookingCommandSourceRepository(
              dataSource,
              manager,
            ).load(createOrganizationOperationScope(context), {
              serviceOfferingId: current.serviceOfferingId,
              occurrenceId: input.replacement.kind === "FIXED_OCCURRENCE"
                ? input.replacement.occurrenceId
                : null,
              requestedResourceIds: Object.freeze(input.resourceSelections.flatMap(
                (selection) => selection.targetKind === "RESOURCE"
                  ? [selection.targetId]
                  : [],
              )),
            }, "existing-booking");
            requireExpectedOccurrenceInterval(input.replacement, source);
            const startInstant = source.occurrence?.startInstant
              ?? (input.replacement.kind === "ON_DEMAND"
                ? input.replacement.startInstant
                : "");
            const endInstant = source.occurrence?.endInstant
              ?? (input.replacement.kind === "ON_DEMAND"
                ? input.replacement.endInstant
                : "");
            requirePublicOfferingSchedule(source, startInstant, endInstant);
            const timeZone = source.occurrence?.timeZone
              ?? (input.replacement.kind === "ON_DEMAND"
                ? input.replacement.timeZone
                : "");
            replacement = createBookingSeriesReplacementInput({
              bookingId: randomUUID(),
              occurrenceId: source.occurrence?.occurrenceId ?? null,
              startInstant,
              endInstant,
              timeZone,
              allocations: preparePublicOperationalAllocations(
                source,
                input.resourceSelections,
                startInstant,
                endInstant,
                timeZone,
              ),
            });
          }
          return repository.recordOccurrenceOverride(context, {
            bookingSeriesId: input.bookingSeriesId,
            changedInstant: (await readDatabaseTime(manager)).toISOString(),
            overrideId,
            recurrenceId: input.selectedRecurrenceId,
            replacement,
          });
        },
      });
    },

    splitForwardPublic(context, suppliedInput) {
      const input = createPublicBookingSeriesForwardSplitCommand(suppliedInput);
      const overrideId = randomUUID();
      return mutate(context, {
        action: "booking_series.forward.edited",
        auditEntryId: randomUUID(),
        bookingSeriesId: input.bookingSeriesId,
        idempotencyKey: input.idempotencyKey,
        operation: "bookingSeries.splitForward",
        requestValue: input,
        occurrenceAudit: {
          action: "booking_series.forward.override.recorded",
          auditEntryId: randomUUID(),
          overrideId,
          recurrenceId: input.selectedRecurrenceId,
        },
        run(repository) {
          return repository.splitForward(context, {
            bookingSeriesId: input.bookingSeriesId,
            newBookingSeriesId: randomUUID(),
            overrideId,
            recurrenceId: input.selectedRecurrenceId,
          });
        },
      });
    },

    editWholePublic(context, suppliedInput) {
      const input = createPublicBookingSeriesWholeEditCommand(suppliedInput);
      const organizationId = requireTrustedOrganizationId(context);
      return mutate(context, {
        action: "booking_series.whole.edited",
        auditEntryId: randomUUID(),
        bookingSeriesId: input.bookingSeriesId,
        idempotencyKey: input.idempotencyKey,
        operation: "bookingSeries.editWhole",
        requestValue: input,
        async prepareRepositoryOptions(manager) {
          const prepare = replacementPreparation(context, input.extensionData);
          return { ...await prepare?.(manager), deriveResourceTimeZones: true };
        },
        async run(repository, manager) {
          const rows = await manager.getRepository<StoredSeriesBookingRow>(
            "ReserbaseBooking",
          ).find({
            where: {
              organizationId,
              bookingSeriesId: input.bookingSeriesId,
              status: In(["HOLD", "PENDING", "CONFIRMED"]),
            } as never,
            order: { recurrenceId: "ASC", bookingId: "ASC" } as never,
          });
          if (rows.length === 0) {
            throw new TypeError("Booking series was not found.");
          }
          const replacements = await Promise.all(rows.map(async (row) => {
            const source = await createTypeOrmBookingCommandSourceRepository(
              dataSource,
              manager,
            ).load(createOrganizationOperationScope(context), {
              serviceOfferingId: row.serviceOfferingId,
              occurrenceId: row.occurrenceId,
              requestedResourceIds: Object.freeze(input.resourceSelections.flatMap(
                (selection) => selection.targetKind === "RESOURCE"
                  ? [selection.targetId]
                  : [],
              )),
            }, "existing-booking");
            const startInstant = row.startAt.toISOString();
            const endInstant = new Date(
              row.startAt.getTime() + input.durationMinutes * 60_000,
            ).toISOString();
            requirePublicOfferingSchedule(source, startInstant, endInstant);
            return createBookingSeriesReplacementInput({
              bookingId: randomUUID(),
              occurrenceId: row.occurrenceId,
              startInstant,
              endInstant,
              timeZone: row.timeZone,
              allocations: preparePublicOperationalAllocations(
                source,
                input.resourceSelections,
                startInstant,
                endInstant,
                row.timeZone,
              ),
            });
          }));
          return repository.editWhole(context, {
            bookingSeriesId: input.bookingSeriesId,
            changedInstant: (await readDatabaseTime(manager)).toISOString(),
            durationMinutes: input.durationMinutes,
            replacements,
          });
        },
      });
    },

    create(context, suppliedInput) {
      const input = snapshotSeriesCreateInput(suppliedInput);
      const organizationId = requireTrustedOrganizationId(context);
      const authenticated = authenticateSeriesCreateInput(
        input.series,
        input.bookings,
      );
      let bookings = authenticated.bookings;
      let extensions: readonly Awaited<ReturnType<PublicBookingCreationPreparation>>[] = [];
      return mutate(context, {
        action: "booking_series.created",
        auditEntryId: input.auditEntryId,
        bookingSeriesId: authenticated.series.bookingSeriesId,
        creating: true,
        idempotencyKey: input.idempotencyKey,
        operation: "bookingSeries.create",
        requestValue: { requestFingerprint: authenticated.requestFingerprint },
        async prepareRepositoryOptions(manager) {
          const { series } = authenticated;
          if (context.principal.kind !== "principal"
            || series.organizationId !== organizationId
            || series.createdByPrincipalId !== context.principal.principalId
            || authenticated.bookings.some((booking) => (
              booking.organizationId !== series.organizationId
              || booking.createdByPrincipalId !== series.createdByPrincipalId
              || booking.serviceOfferingId !== series.serviceOfferingId
              || booking.scopeNodeId !== series.scopeNodeId
              || booking.bookingSeriesId !== series.bookingSeriesId
            ))) {
            throw tenantRecordNotFound();
          }
          if (prepare !== undefined) {
            const source = await createTypeOrmBookingCommandSourceRepository(dataSource, manager)
              .load(createOrganizationOperationScope(context), {
                serviceOfferingId: authenticated.series.serviceOfferingId,
                occurrenceId: null,
                requestedResourceIds: [],
              });
            const preparedExtensions = [];
            const preparedBookings = [];
            for (const booking of authenticated.bookings) {
              const extension = await preparePublicBookingExtension({
                prepare,
                context,
                manager,
                offering: source.offering,
                extensionData: undefined,
                series: { memberCount: authenticated.bookings.length },
              });
              preparedExtensions.push(extension);
              preparedBookings.push({
                ...booking,
                externalIdentifiers: extension?.externalIdentifiers ?? booking.externalIdentifiers,
              });
            }
            bookings = preparedBookings;
            extensions = preparedExtensions;
          }
          await reclaimFixedBookingHolds(
            dataSource, manager, context, expiredHoldActorPrincipalId ?? context.principal.principalId, bookings,
          );
          return prepareTypeOrmBookingSeriesCreate(dataSource, manager, organizationId, bookings);
        },
        async run(repository) {
          const result = await repository.create(context, { series: authenticated.series, bookings });
          for (const [index, extension] of extensions.entries()) {
            await extension?.persist(bookings[index]!.bookingId);
          }
          return result;
        },
      });
    },

    editOccurrence(context, suppliedInput) {
      const input = { ...suppliedInput };
      const bookingSeriesId = requireIdentifier(input.bookingSeriesId);
      const replacement = input.replacement === null
        ? null
        : createBookingSeriesReplacementInput(input.replacement);
      return mutate(context, {
        action: "booking_series.occurrence.edited",
        auditEntryId: input.auditEntryId,
        bookingSeriesId,
        idempotencyKey: input.idempotencyKey,
        operation: "bookingSeries.editOccurrence",
        requestValue: { ...input, replacement },
        occurrenceAudit: {
          action: "booking_series.occurrence.override.recorded",
          auditEntryId: input.occurrenceAuditEntryId,
          overrideId: input.overrideId,
          recurrenceId: input.recurrenceId,
        },
        prepareRepositoryOptions: replacementPreparation(
          context, undefined, undefined, replacement === null ? undefined : [replacement],
        ),
        run(repository) {
          return repository.recordOccurrenceOverride(context, {
            bookingSeriesId,
            changedInstant: input.changedInstant,
            overrideId: input.overrideId,
            recurrenceId: input.recurrenceId,
            replacement,
          });
        },
      });
    },

    editForward(context, suppliedInput) {
      const input = { ...suppliedInput };
      const bookingSeriesId = requireIdentifier(input.bookingSeriesId);
      return mutate(context, {
        action: "booking_series.forward.edited",
        auditEntryId: input.auditEntryId,
        bookingSeriesId,
        idempotencyKey: input.idempotencyKey,
        operation: "bookingSeries.splitForward",
        requestValue: input,
        occurrenceAudit: {
          action: "booking_series.forward.override.recorded",
          auditEntryId: input.occurrenceAuditEntryId,
          overrideId: input.overrideId,
          recurrenceId: input.recurrenceId,
        },
        run(repository) {
          return repository.splitForward(context, {
            bookingSeriesId,
            newBookingSeriesId: input.newBookingSeriesId,
            overrideId: input.overrideId,
            recurrenceId: input.recurrenceId,
          });
        },
      });
    },

    editWhole(context, suppliedInput) {
      const input = { ...suppliedInput };
      const bookingSeriesId = requireIdentifier(input.bookingSeriesId);
      if (!Array.isArray(input.replacements)) {
        throw new TypeError("Whole-series replacements must be an array.");
      }
      const replacements = Object.freeze(
        input.replacements.map(createBookingSeriesReplacementInput),
      );
      return mutate(context, {
        action: "booking_series.whole.edited",
        auditEntryId: input.auditEntryId,
        bookingSeriesId,
        idempotencyKey: input.idempotencyKey,
        operation: "bookingSeries.editWhole",
        requestValue: wholeEditRequestValue(input, replacements),
        prepareRepositoryOptions: replacementPreparation(context, undefined, undefined, replacements),
        run(repository) {
          return repository.editWhole(context, {
            bookingSeriesId,
            changedInstant: input.changedInstant,
            durationMinutes: input.durationMinutes,
            replacements,
          });
        },
      });
    },
  });
}
