import { createHash } from "node:crypto";
import { types as utilTypes } from "node:util";

import {
  createAuditAppendInput,
  createBookingSeriesReplacementInput,
  requireCreatedBookingSeriesPlan,
  requireIdentifier,
  requireTrustedOrganizationId,
  startBooking,
  type BookingSeriesPlan,
  type BookingSeriesReplacementInput,
  type BookingStartInput,
  type StoredIdempotencyOutcome,
  type TrustedOrganizationContext,
} from "@reserbase/core";
import {
  createTypeOrmAuditRepository,
  createTypeOrmBookingSeriesRepository,
  createTypeOrmIdempotencyRepository,
  prepareTypeOrmBookingSeriesCreate,
  retryInventoryTransaction,
  runTypeOrmBookingSeriesTransaction,
  type InventoryRetryOptions,
  type TypeOrmBookingSeriesRepository,
  type TypeOrmBookingSeriesRepositoryOptions,
} from "@reserbase/typeorm";
import type { DataSource, EntityManager } from "typeorm";

import { createAuditService } from "../audit/audit-service.js";
import { createIdempotencyService } from "../idempotency/idempotency-service.js";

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
  route: string;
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
  ): ReturnType<TypeOrmBookingSeriesRepository["create"]>;
}>;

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
  return Object.freeze({
    status: creating ? 201 : 200,
    headers: Object.freeze({ "content-type": "application/json" }),
    body: Object.freeze({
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
  return Object.freeze({
    status: creating ? 201 : 200,
    headers: Object.freeze({ "content-type": "application/json" }),
    body: Object.freeze({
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
    typeof value.body !== "object"
    || value.body === null
    || Array.isArray(value.body)
  ) {
    throw new TypeError("Stored booking series outcome is invalid.");
  }
  const body = value.body as Readonly<Record<string, unknown>>;
  if (Array.isArray(body.bookingIds) && Array.isArray(body.recurrenceIds)) {
    return Object.freeze({
      status: value.status,
      headers: value.headers,
      body: Object.freeze({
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
  return Object.freeze({
    status: value.status,
    headers: value.headers,
    body: Object.freeze({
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
}>): BookingSeriesService {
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
  ) {
    throw new TypeError("Booking series service configuration is invalid.");
  }
  const dataSource = config.dataSource;
  const retryOptions = config.retryOptions ?? {};
  const transactionProbe = config.transactionProbe;

  const mutate = async (
    context: TrustedOrganizationContext,
    plan: MutationPlan,
  ) => {
    let attempt = 0;
    return retryInventoryTransaction(async () => {
      attempt += 1;
      return runTypeOrmBookingSeriesTransaction(dataSource, async (manager) => {
        const idempotency = createIdempotencyService({
          store: createTypeOrmIdempotencyRepository(dataSource, manager),
        });
        const claim = await idempotency.claim(context, {
          operation: plan.operation,
          route: plan.route,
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
          repositoryOptions,
        );
        const persisted = await plan.run(repository);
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
          context,
          claim.claimId,
          storedOutcome(persisted, plan.creating ?? false),
        );
        await transactionProbe?.({ attempt, phase: "BEFORE_COMMIT" });
        return outcome(persisted, plan.creating ?? false);
      });
    }, retryOptions);
  };

  return Object.freeze<BookingSeriesService>({
    create(context, suppliedInput) {
      const input = snapshotSeriesCreateInput(suppliedInput);
      const organizationId = requireTrustedOrganizationId(context);
      const authenticated = authenticateSeriesCreateInput(
        input.series,
        input.bookings,
      );
      return mutate(context, {
        action: "booking_series.created",
        auditEntryId: input.auditEntryId,
        bookingSeriesId: authenticated.series.bookingSeriesId,
        creating: true,
        idempotencyKey: input.idempotencyKey,
        operation: "booking-series.create",
        route: "/booking-series",
        requestValue: { requestFingerprint: authenticated.requestFingerprint },
        prepareRepositoryOptions(manager) {
          return prepareTypeOrmBookingSeriesCreate(
            dataSource,
            manager,
            organizationId,
            authenticated.bookings,
          );
        },
        run(repository) {
          return repository.create(context, {
            series: authenticated.series,
            bookings: authenticated.bookings,
          });
        },
      });
    },

    editOccurrence(context, input) {
      const bookingSeriesId = requireIdentifier(input.bookingSeriesId);
      const replacement = input.replacement === null
        ? null
        : createBookingSeriesReplacementInput(input.replacement);
      return mutate(context, {
        action: "booking_series.occurrence.edited",
        auditEntryId: input.auditEntryId,
        bookingSeriesId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking-series.occurrence.edit",
        route: `/booking-series/${bookingSeriesId}/occurrences/${input.recurrenceId}`,
        requestValue: { ...input, replacement },
        occurrenceAudit: {
          action: "booking_series.occurrence.override.recorded",
          auditEntryId: input.occurrenceAuditEntryId,
          overrideId: input.overrideId,
          recurrenceId: input.recurrenceId,
        },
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

    editForward(context, input) {
      const bookingSeriesId = requireIdentifier(input.bookingSeriesId);
      return mutate(context, {
        action: "booking_series.forward.edited",
        auditEntryId: input.auditEntryId,
        bookingSeriesId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking-series.forward.edit",
        route: `/booking-series/${bookingSeriesId}/forward/${input.recurrenceId}`,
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

    editWhole(context, input) {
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
        operation: "booking-series.whole.edit",
        route: `/booking-series/${bookingSeriesId}`,
        requestValue: { ...input, replacements },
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
