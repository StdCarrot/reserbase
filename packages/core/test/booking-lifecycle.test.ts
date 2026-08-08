import { describe, expect, test } from "vitest";

import * as coreApi from "../src/index.js";

type BookingStatus =
  | "HOLD"
  | "PENDING"
  | "CONFIRMED"
  | "REJECTED"
  | "CANCELLED"
  | "EXPIRED"
  | "COMPLETED"
  | "NO_SHOW";

type Booking = Readonly<Record<string, unknown>> & Readonly<{
  allocations: readonly Readonly<Record<string, unknown>>[];
  bookingId: string;
  holdExpiresInstant: string | null;
  metadata: Readonly<Record<string, unknown>>;
  policySnapshot: Readonly<Record<string, unknown>>;
  priceSnapshot: Readonly<Record<string, unknown>>;
  status: BookingStatus;
  unmetRequirements: readonly string[];
  updatedInstant: string;
}>;

type BookingTransition = Readonly<{
  booking: Booking;
  inventoryAction: Readonly<{
    kind: "RESERVE" | "RETAIN" | "RELEASE" | "REPLACE";
    allocations?: readonly Readonly<Record<string, unknown>>[];
    previousAllocations?: readonly Readonly<Record<string, unknown>>[];
    replacementAllocations?: readonly Readonly<Record<string, unknown>>[];
  }>;
}>;

type BookingLifecyclePolicySnapshot = Readonly<{
  approvalRequirementId: string | null;
  assignmentRequirementIds: readonly string[];
  cancellationCutoffMinutes: number | null;
  paymentRequirementId: string | null;
  paymentTiming: "BEFORE_APPROVAL" | "AFTER_APPROVAL" | null;
  reschedulingCutoffMinutes: number | null;
}> & Readonly<Record<string, unknown>>;

type BookingApi = Readonly<{
  approveBooking: (
    booking: Booking,
    input: Readonly<{ approvedInstant: string; requirementId: string }>,
  ) => BookingTransition;
  cancelBooking: (
    booking: Booking,
    input: Readonly<{
      cancelledByPrincipalId: string;
      cancelledInstant: string;
      reason: string | null;
    }>,
  ) => BookingTransition;
  changeBookingPartySize: (
    booking: Booking,
    input: Readonly<{
      allocations: readonly Readonly<Record<string, unknown>>[];
      changedInstant: string;
      partySize: number;
    }>,
  ) => BookingTransition;
  completeBooking: (
    booking: Booking,
    input: Readonly<{
      completedByPrincipalId: string;
      completedInstant: string;
    }>,
  ) => BookingTransition;
  createBooking: (input: Readonly<Record<string, unknown>>) => Booking;
  createBookingLifecyclePolicySnapshot: (
    input: BookingLifecyclePolicySnapshot,
  ) => BookingLifecyclePolicySnapshot;
  expireBookingHold: (
    booking: Booking,
    currentInstant: string,
  ) => BookingTransition;
  markBookingNoShow: (
    booking: Booking,
    currentInstant: string,
  ) => BookingTransition;
  rejectBooking: (
    booking: Booking,
    rejectedInstant: string,
  ) => BookingTransition;
  releaseBookingHold: (
    booking: Booking,
    releasedInstant: string,
  ) => BookingTransition;
  requireCreatedBookingLifecyclePolicySnapshot: (
    value: BookingLifecyclePolicySnapshot,
  ) => BookingLifecyclePolicySnapshot;
  requireCreatedBookingTransition: (
    value: BookingTransition,
  ) => BookingTransition;
  rescheduleBooking: (
    booking: Booking,
    input: Readonly<{
      allocations: readonly Readonly<Record<string, unknown>>[];
      endInstant: string;
      rescheduledInstant: string;
      startInstant: string;
      timeZone: string;
    }>,
  ) => BookingTransition;
  satisfyBookingRequirement: (
    booking: Booking,
    input: Readonly<{ requirementId: string; satisfiedInstant: string }>,
  ) => BookingTransition;
  startBooking: (
    input: Readonly<Record<string, unknown>>,
  ) => BookingTransition;
}>;

const api = coreApi as unknown as BookingApi;

const createdInstant = "2026-07-16T00:00:00.000Z";
const startInstant = "2026-07-20T10:00:00.000Z";
const endInstant = "2026-07-20T11:00:00.000Z";

function allocation(id = "allocation-one") {
  return {
    bookingAllocationId: id,
    resourceRequirementId: "requirement-one",
    targetKind: "RESOURCE",
    targetId: "resource-one",
    quantity: 1,
    allocationStartInstant: startInstant,
    allocationEndInstant: endInstant,
    timeZone: "UTC",
  };
}

function policySnapshot(
  overrides: Partial<BookingLifecyclePolicySnapshot> = {},
) {
  return api.createBookingLifecyclePolicySnapshot({
    approvalRequirementId: "approval",
    paymentRequirementId: "payment",
    paymentTiming: "BEFORE_APPROVAL",
    assignmentRequirementIds: ["assignment"],
    cancellationCutoffMinutes: 60,
    reschedulingCutoffMinutes: 30,
    ...overrides,
  });
}

function bookingInput(
  status: BookingStatus = "CONFIRMED",
  overrides: Readonly<Record<string, unknown>> = {},
) {
  const holdExpiresInstant = status === "HOLD" || status === "EXPIRED"
    ? "2026-07-16T00:10:00.000Z"
    : null;
  const cancelled = status === "CANCELLED";
  const completed = status === "COMPLETED";
  const updatedInstant = cancelled
    ? "2026-07-19T09:00:00.000Z"
    : completed || status === "NO_SHOW"
      ? endInstant
      : status === "EXPIRED" ? holdExpiresInstant : createdInstant;
  return {
    organizationId: "organization-one",
    bookingId: `booking-${status.toLowerCase()}`,
    serviceOfferingId: "offering-one",
    scopeNodeId: "location-one",
    createdByPrincipalId: "principal-one",
    occurrenceId: null,
    bookingSeriesId: null,
    recurrenceId: null,
    startInstant,
    endInstant,
    timeZone: "UTC",
    partySize: 1,
    participantIds: ["participant-one"],
    status,
    policySnapshot: policySnapshot(),
    priceSnapshot: { amountMinor: 10_000, currency: "USD" },
    unmetRequirements: status === "PENDING"
      ? ["approval"]
      : status === "HOLD" ? ["approval", "payment", "assignment"] : [],
    holdExpiresInstant,
    cancelledInstant: cancelled ? "2026-07-19T09:00:00.000Z" : null,
    cancelledByPrincipalId: cancelled ? "principal-manager" : null,
    cancellationReason: cancelled ? "customer request" : null,
    completedInstant: completed ? endInstant : null,
    completedByPrincipalId: completed ? "principal-manager" : null,
    externalIdentifiers: { source: { id: "external-one" } },
    metadata: { intake: { locale: "en" } },
    createdInstant,
    updatedInstant,
    allocations: [allocation()],
    ...overrides,
  };
}

function startInput(overrides: Readonly<Record<string, unknown>> = {}) {
  const input = bookingInput("CONFIRMED", overrides);
  const {
    cancelledByPrincipalId: _cancelledByPrincipalId,
    cancelledInstant: _cancelledInstant,
    cancellationReason: _cancellationReason,
    completedByPrincipalId: _completedByPrincipalId,
    completedInstant: _completedInstant,
    status: _status,
    updatedInstant: _updatedInstant,
    ...start
  } = input;
  return start;
}

describe("booking aggregate and lifecycle", () => {
  test("authenticates explicit lifecycle policy snapshots", () => {
    const input: BookingLifecyclePolicySnapshot = {
      approvalRequirementId: "approval",
      paymentRequirementId: "payment",
      paymentTiming: "BEFORE_APPROVAL",
      assignmentRequirementIds: ["assignment"],
      cancellationCutoffMinutes: 60,
      reschedulingCutoffMinutes: 30,
    };
    const policy = api.createBookingLifecyclePolicySnapshot(input);
    expect(policy).toEqual(input);
    expect(Object.isFrozen(policy)).toBe(true);
    expect(api.requireCreatedBookingLifecyclePolicySnapshot(policy)).toBe(policy);
    expect(() => api.requireCreatedBookingLifecyclePolicySnapshot({ ...policy }))
      .toThrow(TypeError);
    expect(() => api.createBookingLifecyclePolicySnapshot({
      ...input,
      paymentRequirementId: null,
    })).toThrow(TypeError);

    let accessorReads = 0;
    const accessor = Object.defineProperty({}, "approvalRequirementId", {
      enumerable: true,
      get() {
        accessorReads += 1;
        return "approval";
      },
    });
    expect(() => api.createBookingLifecyclePolicySnapshot(
      accessor as BookingLifecyclePolicySnapshot,
    )).toThrow(TypeError);
    expect(accessorReads).toBe(0);

    let proxyReads = 0;
    const proxy = new Proxy(input, {
      get(target, key, receiver) {
        proxyReads += 1;
        return Reflect.get(target, key, receiver);
      },
    });
    expect(() => api.createBookingLifecyclePolicySnapshot(proxy)).toThrow(TypeError);
    expect(proxyReads).toBe(0);
  });

  test("preserves the complete resolved booking policy as immutable JSON", () => {
    const nested = {
      allowedActors: ["manager"],
      retry: { enabled: true },
    };
    const input: BookingLifecyclePolicySnapshot = {
      approvalRequirementId: "approval",
      paymentRequirementId: "payment",
      paymentTiming: "AFTER_APPROVAL",
      assignmentRequirementIds: ["room", "teacher"],
      cancellationCutoffMinutes: 60,
      reschedulingCutoffMinutes: 30,
      approvalRule: "MANAGER",
      assignmentPolicy: "ASSIGN_AT_APPROVAL",
      paymentRule: { capture: "AFTER_APPROVAL" },
      refundPolicy: { mode: "FULL_OR_PARTIAL" },
      holdPolicy: { lifetimeMinutes: 10 },
      extensionPolicy: nested,
    };
    const policy = api.createBookingLifecyclePolicySnapshot(input);
    nested.allowedActors[0] = "customer";
    nested.retry.enabled = false;

    expect(policy).toMatchObject({
      approvalRule: "MANAGER",
      assignmentPolicy: "ASSIGN_AT_APPROVAL",
      paymentRule: { capture: "AFTER_APPROVAL" },
      refundPolicy: { mode: "FULL_OR_PARTIAL" },
      holdPolicy: { lifetimeMinutes: 10 },
      extensionPolicy: {
        allowedActors: ["manager"],
        retry: { enabled: true },
      },
    });
    expect(Object.isFrozen(policy.extensionPolicy)).toBe(true);
    expect(Object.isFrozen(
      (policy.extensionPolicy as { retry: object }).retry,
    )).toBe(true);
    expect(() => api.requireCreatedBookingLifecyclePolicySnapshot({ ...policy }))
      .toThrow(TypeError);

    let accessorReads = 0;
    const accessor = Object.defineProperty({}, "mode", {
      enumerable: true,
      get() {
        accessorReads += 1;
        return "FULL";
      },
    });
    expect(() => api.createBookingLifecyclePolicySnapshot({
      ...input,
      refundPolicy: accessor,
    })).toThrow(TypeError);
    expect(accessorReads).toBe(0);

    let proxyReads = 0;
    const proxy = new Proxy({ capture: "BEFORE_APPROVAL" }, {
      get(target, key, receiver) {
        proxyReads += 1;
        return Reflect.get(target, key, receiver);
      },
    });
    expect(() => api.createBookingLifecyclePolicySnapshot({
      ...input,
      paymentRule: proxy,
    })).toThrow(TypeError);
    expect(proxyReads).toBe(0);
  });

  test("requires the exact configured requirement set when a booking starts", () => {
    expect(() => api.startBooking(startInput({
      bookingId: "booking-missing-initial-requirements",
      holdExpiresInstant: null,
      unmetRequirements: [],
    }))).toThrow(TypeError);
    expect(() => api.startBooking(startInput({
      bookingId: "booking-unknown-initial-requirement",
      holdExpiresInstant: null,
      unmetRequirements: ["approval", "payment", "assignment", "unknown"],
    }))).toThrow(TypeError);
  });

  test("exports the aggregate and pure lifecycle surface", () => {
    for (const operation of [
      api.createBooking,
      api.startBooking,
      api.releaseBookingHold,
      api.approveBooking,
      api.satisfyBookingRequirement,
      api.rejectBooking,
      api.expireBookingHold,
      api.cancelBooking,
      api.rescheduleBooking,
      api.completeBooking,
      api.markBookingNoShow,
    ]) {
      expect(typeof operation).toBe("function");
    }
  });

  test("validates all eight complete migration-5 booking outcomes", () => {
    const statuses: readonly BookingStatus[] = [
      "HOLD",
      "PENDING",
      "CONFIRMED",
      "REJECTED",
      "CANCELLED",
      "EXPIRED",
      "COMPLETED",
      "NO_SHOW",
    ];
    for (const status of statuses) {
      const booking = api.createBooking(bookingInput(status));
      expect(booking.status).toBe(status);
      expect(booking).toMatchObject({
        organizationId: "organization-one",
        serviceOfferingId: "offering-one",
        scopeNodeId: "location-one",
        createdByPrincipalId: "principal-one",
        occurrenceId: null,
        bookingSeriesId: null,
        recurrenceId: null,
        startInstant,
        endInstant,
        timeZone: "UTC",
        partySize: 1,
        participantIds: ["participant-one"],
        externalIdentifiers: { source: { id: "external-one" } },
        metadata: { intake: { locale: "en" } },
        createdInstant,
      });
      expect(booking.allocations).toHaveLength(1);
      expect(Object.isFrozen(booking)).toBe(true);
    }
  });

  test("copies and deeply freezes snapshots, identifiers, and historical allocations", () => {
    const input = bookingInput("CONFIRMED");
    const booking = api.createBooking(input);
    (input.priceSnapshot as { amountMinor: number }).amountMinor = 1;
    (input.metadata as { intake: { locale: string } }).intake.locale = "ko";
    (input.allocations as ReturnType<typeof allocation>[])[0]!.targetId = "other";

    expect(booking.policySnapshot).toMatchObject({
      approvalRequirementId: "approval",
    });
    expect(booking.priceSnapshot).toMatchObject({ amountMinor: 10_000 });
    expect(booking.metadata).toMatchObject({ intake: { locale: "en" } });
    expect(booking.allocations[0]).toMatchObject({ targetId: "resource-one" });
    expect(Object.isFrozen(booking.policySnapshot)).toBe(true);
    expect(Object.isFrozen(booking.allocations)).toBe(true);
    expect(Object.isFrozen(booking.allocations[0])).toBe(true);
  });

  test("rejects invalid migration-5 projection fields and status data", () => {
    const invalidConfirmedInputs = [
      { organizationId: "" },
      { serviceOfferingId: "" },
      { scopeNodeId: "" },
      { createdByPrincipalId: "" },
      { occurrenceId: "" },
      { bookingSeriesId: "series-one", recurrenceId: null },
      { bookingSeriesId: null, recurrenceId: "recurrence-one" },
      { startInstant: endInstant },
      { timeZone: "Not/AZone" },
      { partySize: 0 },
      { participantIds: ["participant-one", "participant-one"] },
      { status: "UNKNOWN" },
      { policySnapshot: { cancellationCutoffMinutes: -1 } },
      { priceSnapshot: { amountMinor: Number.NaN } },
      { unmetRequirements: ["payment", "payment"] },
      { updatedInstant: "2026-07-15T23:59:59.999Z" },
      { allocations: [{ ...allocation(), quantity: 0 }] },
      { externalIdentifiers: { value: Symbol("invalid") } },
      { metadata: { callback: () => undefined } },
    ];
    for (const override of invalidConfirmedInputs) {
      expect(() => api.createBooking(bookingInput("CONFIRMED", override)))
        .toThrow(TypeError);
    }
    expect(() => api.createBooking(bookingInput("HOLD", {
      holdExpiresInstant: null,
    }))).toThrow(TypeError);
    expect(() => api.createBooking(bookingInput("CANCELLED", {
      cancelledByPrincipalId: null,
    }))).toThrow(TypeError);
    expect(() => api.createBooking(bookingInput("COMPLETED", {
      completedInstant: null,
    }))).toThrow(TypeError);
  });

  test("rejects impossible hydrated lifecycle timestamps", () => {
    expect(() => api.createBooking(bookingInput("REJECTED", {
      holdExpiresInstant: createdInstant,
    }))).toThrow(TypeError);
    expect(() => api.createBooking(bookingInput("CANCELLED", {
      cancelledInstant: "2026-07-15T23:59:59.999Z",
    }))).toThrow(TypeError);
    expect(() => api.createBooking(bookingInput("COMPLETED", {
      completedInstant: startInstant,
    }))).toThrow(TypeError);
    for (const status of ["COMPLETED", "NO_SHOW"] as const) {
      expect(() => api.createBooking(bookingInput(status, {
        holdExpiresInstant: "2026-07-16T00:10:00.000Z",
      }))).toThrow(TypeError);
    }
    expect(() => api.createBooking(bookingInput("EXPIRED", {
      updatedInstant: "2026-07-16T00:09:59.999Z",
    }))).toThrow(TypeError);
    expect(api.createBooking(bookingInput("EXPIRED", {
      updatedInstant: "2026-07-16T00:10:00.000Z",
    })).status).toBe("EXPIRED");
    expect(() => api.createBooking(bookingInput("CANCELLED", {
      cancelledInstant: "2026-07-19T09:00:00.001Z",
      updatedInstant: "2026-07-19T09:00:00.000Z",
    }))).toThrow(TypeError);
    expect(() => api.createBooking(bookingInput("COMPLETED", {
      completedInstant: "2026-07-20T11:00:00.001Z",
      updatedInstant: "2026-07-20T11:00:00.000Z",
    }))).toThrow(TypeError);
  });

  test("rejects unconfigured hydrated requirements before they can confirm", () => {
    const policy = policySnapshot({
      paymentRequirementId: null,
      paymentTiming: null,
      assignmentRequirementIds: [],
    });
    expect(() => {
      const rogue = api.createBooking(bookingInput("PENDING", {
        policySnapshot: policy,
        unmetRequirements: ["rogue"],
      }));
      api.satisfyBookingRequirement(rogue, {
        requirementId: "rogue",
        satisfiedInstant: "2026-07-16T00:01:00.000Z",
      });
    }).toThrow(TypeError);
  });

  test("requires completed and no-show hydration to have no unmet requirements", () => {
    for (const status of ["COMPLETED", "NO_SHOW"] as const) {
      expect(() => api.createBooking(bookingInput(status, {
        unmetRequirements: ["approval"],
      }))).toThrow(TypeError);
    }
  });

  test("rejects active payment-order contradictions but retains terminal history", () => {
    expect(() => api.createBooking(bookingInput("PENDING", {
      unmetRequirements: ["payment"],
    }))).toThrow(TypeError);
    expect(() => api.createBooking(bookingInput("PENDING", {
      policySnapshot: policySnapshot({ paymentTiming: "AFTER_APPROVAL" }),
      unmetRequirements: ["approval"],
    }))).toThrow(TypeError);

    expect(api.createBooking(bookingInput("PENDING", {
      unmetRequirements: ["approval"],
    })).status).toBe("PENDING");
    expect(api.createBooking(bookingInput("PENDING", {
      policySnapshot: policySnapshot({ paymentTiming: "AFTER_APPROVAL" }),
      unmetRequirements: ["payment"],
    })).status).toBe("PENDING");
    for (const status of ["REJECTED", "CANCELLED", "EXPIRED"] as const) {
      expect(api.createBooking(bookingInput(status, {
        unmetRequirements: ["payment"],
      })).status).toBe(status);
    }
  });

  test("orders start and reschedule operations without restricting hydration", () => {
    const noRequirementsPolicy = policySnapshot({
      approvalRequirementId: null,
      paymentRequirementId: null,
      paymentTiming: null,
      assignmentRequirementIds: [],
      reschedulingCutoffMinutes: null,
    });
    expect(api.startBooking(startInput({
      bookingId: "booking-start-operation-equal",
      createdInstant: startInstant,
      holdExpiresInstant: null,
      policySnapshot: noRequirementsPolicy,
      unmetRequirements: [],
    })).booking.status).toBe("CONFIRMED");
    expect(() => api.startBooking(startInput({
      bookingId: "booking-start-operation-after-range",
      createdInstant: "2026-07-20T10:00:00.001Z",
      holdExpiresInstant: null,
      policySnapshot: noRequirementsPolicy,
      unmetRequirements: [],
    }))).toThrow(TypeError);

    expect(api.createBooking(bookingInput("CONFIRMED", {
      bookingId: "booking-historical-range",
      startInstant: "2026-07-15T10:00:00.000Z",
      endInstant: "2026-07-15T11:00:00.000Z",
    })).status).toBe("CONFIRMED");

    const original = api.createBooking(bookingInput("CONFIRMED", {
      bookingId: "booking-reschedule-operation-order",
      policySnapshot: noRequirementsPolicy,
    }));
    const replacementAllocation = (
      replacementStartInstant: string,
      replacementEndInstant: string,
    ) => [{
      ...allocation("allocation-rescheduled-operation"),
      allocationStartInstant: replacementStartInstant,
      allocationEndInstant: replacementEndInstant,
    }];
    const replacementEndInstant = "2026-07-21T11:00:00.000Z";
    const equalInstant = "2026-07-21T10:00:00.000Z";
    expect(api.rescheduleBooking(original, {
      allocations: replacementAllocation(equalInstant, replacementEndInstant),
      startInstant: equalInstant,
      endInstant: replacementEndInstant,
      timeZone: "UTC",
      rescheduledInstant: equalInstant,
    }).booking.startInstant).toBe(equalInstant);
    const pastStartInstant = "2026-07-21T09:59:59.999Z";
    expect(() => api.rescheduleBooking(original, {
      allocations: replacementAllocation(
        pastStartInstant,
        replacementEndInstant,
      ),
      startInstant: pastStartInstant,
      endInstant: replacementEndInstant,
      timeZone: "UTC",
      rescheduledInstant: equalInstant,
    })).toThrow(TypeError);
  });

  test("rejects copied aggregates, accessors, and proxies without invoking traps", () => {
    const booking = api.createBooking(bookingInput("CONFIRMED"));
    expect(() => api.cancelBooking({ ...booking }, {
      cancelledByPrincipalId: "principal-manager",
      cancelledInstant: "2026-07-20T09:00:00.000Z",
      reason: null,
    })).toThrow(TypeError);

    let accessorReads = 0;
    const accessorInput = bookingInput("CONFIRMED");
    Object.defineProperty(accessorInput, "organizationId", {
      enumerable: true,
      get() {
        accessorReads += 1;
        return "organization-one";
      },
    });
    expect(() => api.createBooking(accessorInput)).toThrow(TypeError);
    expect(accessorReads).toBe(0);

    let proxyReads = 0;
    const proxy = new Proxy(bookingInput("CONFIRMED"), {
      get(target, key, receiver) {
        proxyReads += 1;
        return Reflect.get(target, key, receiver);
      },
    });
    expect(() => api.createBooking(proxy)).toThrow(TypeError);
    expect(proxyReads).toBe(0);
  });

  test("keeps evolution helpers internal and rejects unsafe transition inputs", () => {
    const booking = api.createBooking(bookingInput("CONFIRMED"));
    let accessorReads = 0;
    const accessor = Object.defineProperty({}, "cancelledInstant", {
      enumerable: true,
      get() {
        accessorReads += 1;
        return "2026-07-20T09:00:00.000Z";
      },
    });
    expect(() => api.cancelBooking(
      booking,
      accessor as Parameters<BookingApi["cancelBooking"]>[1],
    )).toThrow(TypeError);
    expect(accessorReads).toBe(0);

    let proxyReads = 0;
    const proxy = new Proxy({
      cancelledByPrincipalId: "principal-manager",
      cancelledInstant: "2026-07-20T09:00:00.000Z",
      reason: null,
    }, {
      get(target, key, receiver) {
        proxyReads += 1;
        return Reflect.get(target, key, receiver);
      },
    });
    expect(() => api.cancelBooking(booking, proxy)).toThrow(TypeError);
    expect(proxyReads).toBe(0);
    expect("evolveBooking" in coreApi).toBe(false);
    expect("bookingPolicyCutoffMinutes" in coreApi).toBe(false);
    expect("bookingPolicyRequirementId" in coreApi).toBe(false);
    expect("bookingPaymentTiming" in coreApi).toBe(false);
  });

  test("authenticates lifecycle results before repository consumption", () => {
    const result = api.startBooking(startInput({
      bookingId: "booking-transition-authentication",
      holdExpiresInstant: null,
      policySnapshot: policySnapshot({
        approvalRequirementId: null,
        paymentRequirementId: null,
        paymentTiming: null,
        assignmentRequirementIds: [],
      }),
      unmetRequirements: [],
    }));
    expect(api.requireCreatedBookingTransition(result)).toBe(result);
    expect(() => api.requireCreatedBookingTransition({ ...result }))
      .toThrow(TypeError);
    expect(() => api.requireCreatedBookingTransition({
      booking: result.booking,
      inventoryAction: { kind: "RETAIN" },
    } as BookingTransition)).toThrow(TypeError);

    let proxyReads = 0;
    const proxy = new Proxy(result, {
      get(target, key, receiver) {
        proxyReads += 1;
        return Reflect.get(target, key, receiver);
      },
    });
    expect(() => api.requireCreatedBookingTransition(proxy)).toThrow(TypeError);
    expect(proxyReads).toBe(0);
  });

  test("derives only hold, pending, or confirmed create outcomes", () => {
    const hold = api.startBooking(startInput({
      bookingId: "booking-hold-start",
      holdExpiresInstant: "2026-07-16T00:10:00.000Z",
      unmetRequirements: ["approval", "payment", "assignment"],
    }));
    const pending = api.startBooking(startInput({
      bookingId: "booking-pending-start",
      holdExpiresInstant: null,
      unmetRequirements: ["approval", "payment", "assignment"],
    }));
    const confirmed = api.startBooking(startInput({
      bookingId: "booking-confirmed-start",
      holdExpiresInstant: null,
      policySnapshot: policySnapshot({
        approvalRequirementId: null,
        paymentRequirementId: null,
        paymentTiming: null,
        assignmentRequirementIds: [],
      }),
      unmetRequirements: [],
    }));

    expect(hold).toMatchObject({
      booking: { status: "HOLD" },
      inventoryAction: { kind: "RESERVE" },
    });
    expect(pending.booking.status).toBe("PENDING");
    expect(confirmed.booking.status).toBe("CONFIRMED");
    expect(() => api.createBooking(bookingInput("CONFIRMED", {
      unmetRequirements: ["payment"],
    }))).toThrow(TypeError);
  });

  test("expires holds at the inclusive stored boundary and otherwise releases them", () => {
    const hold = api.startBooking(startInput({
      bookingId: "booking-hold",
      holdExpiresInstant: "2026-07-16T00:10:00.000Z",
      policySnapshot: policySnapshot({
        paymentRequirementId: null,
        paymentTiming: null,
        assignmentRequirementIds: [],
      }),
      unmetRequirements: ["approval"],
    })).booking;

    expect(() => api.expireBookingHold(
      hold,
      "2026-07-16T00:09:59.999Z",
    )).toThrow(TypeError);
    expect(api.expireBookingHold(
      hold,
      "2026-07-16T00:10:00.000Z",
    )).toMatchObject({
      booking: { status: "EXPIRED" },
      inventoryAction: { kind: "RELEASE" },
    });
    expect(api.releaseBookingHold(
      hold,
      "2026-07-16T00:05:00.000Z",
    )).toMatchObject({
      booking: {
        holdExpiresInstant: null,
        status: "PENDING",
        unmetRequirements: ["approval"],
      },
      inventoryAction: { kind: "RETAIN" },
    });
    const approved = api.approveBooking(hold, {
      approvedInstant: "2026-07-16T00:01:00.000Z",
      requirementId: "approval",
    });
    expect(approved.booking).toMatchObject({
      status: "HOLD",
      unmetRequirements: [],
    });
    expect(api.releaseBookingHold(
      approved.booking,
      "2026-07-16T00:05:00.000Z",
    ).booking.status).toBe("CONFIRMED");
    expect(() => api.approveBooking(hold, {
      approvedInstant: "2026-07-16T00:10:00.000Z",
      requirementId: "approval",
    })).toThrow(TypeError);
  });

  test("approves, satisfies payment and assignment, and confirms only when none remain", () => {
    const pending = api.startBooking(startInput({
      bookingId: "booking-requirements",
      holdExpiresInstant: null,
      unmetRequirements: ["approval", "payment", "assignment"],
    })).booking;
    expect(() => api.approveBooking(pending, {
      approvedInstant: "2026-07-16T00:01:00.000Z",
      requirementId: "approval",
    })).toThrow(TypeError);
    const paid = api.satisfyBookingRequirement(pending, {
      requirementId: "payment",
      satisfiedInstant: "2026-07-16T00:01:00.000Z",
    });
    const approved = api.approveBooking(paid.booking, {
      approvedInstant: "2026-07-16T00:02:00.000Z",
      requirementId: "approval",
    });
    const assigned = api.satisfyBookingRequirement(approved.booking, {
      requirementId: "assignment",
      satisfiedInstant: "2026-07-16T00:03:00.000Z",
    });

    expect(paid.booking).toMatchObject({
      status: "PENDING",
      unmetRequirements: ["approval", "assignment"],
    });
    expect(approved.booking.status).toBe("PENDING");
    expect(assigned.booking).toMatchObject({
      status: "CONFIRMED",
      unmetRequirements: [],
    });
    expect(assigned.inventoryAction.kind).toBe("RETAIN");
  });

  test("enforces payment after approval when stored policy requires it", () => {
    const pending = api.startBooking(startInput({
      bookingId: "booking-payment-after-approval",
      holdExpiresInstant: null,
      policySnapshot: policySnapshot({
        assignmentRequirementIds: [],
        paymentTiming: "AFTER_APPROVAL",
      }),
      unmetRequirements: ["approval", "payment"],
    })).booking;
    expect(() => api.satisfyBookingRequirement(pending, {
      requirementId: "payment",
      satisfiedInstant: "2026-07-16T00:01:00.000Z",
    })).toThrow(TypeError);
    const approved = api.approveBooking(pending, {
      approvedInstant: "2026-07-16T00:01:00.000Z",
      requirementId: "approval",
    });
    expect(api.satisfyBookingRequirement(approved.booking, {
      requirementId: "payment",
      satisfiedInstant: "2026-07-16T00:02:00.000Z",
    }).booking.status).toBe("CONFIRMED");
  });

  test("combines every configured assignment requirement before confirmation", () => {
    const policy = api.createBookingLifecyclePolicySnapshot({
      approvalRequirementId: "approval",
      paymentRequirementId: "payment",
      paymentTiming: "BEFORE_APPROVAL",
      assignmentRequirementIds: ["room", "teacher"],
      cancellationCutoffMinutes: 60,
      reschedulingCutoffMinutes: 30,
    });
    expect(Object.isFrozen(policy.assignmentRequirementIds)).toBe(true);
    expect(() => api.createBookingLifecyclePolicySnapshot({
      ...policy,
      approvalRequirementId: "room",
    })).toThrow(TypeError);
    expect(() => api.createBookingLifecyclePolicySnapshot({
      ...policy,
      assignmentRequirementIds: ["room", "room"],
    })).toThrow(TypeError);

    const pending = api.startBooking(startInput({
      bookingId: "booking-multi-assignment",
      holdExpiresInstant: null,
      policySnapshot: policy,
      unmetRequirements: ["approval", "payment", "room", "teacher"],
    })).booking;
    const paid = api.satisfyBookingRequirement(pending, {
      requirementId: "payment",
      satisfiedInstant: "2026-07-16T00:01:00.000Z",
    });
    const approved = api.approveBooking(paid.booking, {
      approvedInstant: "2026-07-16T00:02:00.000Z",
      requirementId: "approval",
    });
    const roomAssigned = api.satisfyBookingRequirement(approved.booking, {
      requirementId: "room",
      satisfiedInstant: "2026-07-16T00:03:00.000Z",
    });
    expect(roomAssigned.booking).toMatchObject({
      status: "PENDING",
      unmetRequirements: ["teacher"],
    });
    expect(api.satisfyBookingRequirement(roomAssigned.booking, {
      requirementId: "teacher",
      satisfiedInstant: "2026-07-16T00:04:00.000Z",
    }).booking.status).toBe("CONFIRMED");
  });

  test("rejects pending work and preserves immutable historical allocations", () => {
    const pending = api.startBooking(startInput({
      bookingId: "booking-rejected",
      holdExpiresInstant: null,
      policySnapshot: policySnapshot({
        paymentRequirementId: null,
        paymentTiming: null,
        assignmentRequirementIds: [],
      }),
      unmetRequirements: ["approval"],
    })).booking;
    const transition = api.rejectBooking(
      pending,
      "2026-07-16T00:01:00.000Z",
    );

    expect(transition).toMatchObject({
      booking: { status: "REJECTED" },
      inventoryAction: { kind: "RELEASE" },
    });
    expect(transition.booking).not.toBe(pending);
    expect(transition.booking.allocations).toBe(pending.allocations);
    expect(pending.status).toBe("PENDING");
  });

  test("enforces inclusive cancellation and rescheduling cutoffs", () => {
    const cancellable = api.createBooking(bookingInput("CONFIRMED", {
      bookingId: "booking-cancel-boundary",
    }));
    expect(api.cancelBooking(cancellable, {
      cancelledByPrincipalId: "principal-manager",
      cancelledInstant: "2026-07-20T09:00:00.000Z",
      reason: "customer request",
    })).toMatchObject({
      booking: {
        status: "CANCELLED",
        cancellationReason: "customer request",
      },
      inventoryAction: { kind: "RELEASE" },
    });
    expect(() => api.cancelBooking(cancellable, {
      cancelledByPrincipalId: "principal-manager",
      cancelledInstant: "2026-07-20T09:00:00.001Z",
      reason: null,
    })).toThrow(TypeError);

    const replacement = allocation("allocation-replacement");
    const rescheduled = api.rescheduleBooking(cancellable, {
      allocations: [{
        ...replacement,
        allocationStartInstant: "2026-07-21T10:00:00.000Z",
        allocationEndInstant: "2026-07-21T11:00:00.000Z",
      }],
      startInstant: "2026-07-21T10:00:00.000Z",
      endInstant: "2026-07-21T11:00:00.000Z",
      timeZone: "UTC",
      rescheduledInstant: "2026-07-20T09:30:00.000Z",
    });
    expect(rescheduled).toMatchObject({
      booking: { startInstant: "2026-07-21T10:00:00.000Z" },
      inventoryAction: {
        kind: "REPLACE",
        previousAllocations: [{ bookingAllocationId: "allocation-one" }],
        replacementAllocations: [{
          bookingAllocationId: "allocation-replacement",
        }],
      },
    });
    expect(() => api.rescheduleBooking(cancellable, {
      allocations: [replacement],
      startInstant,
      endInstant,
      timeZone: "UTC",
      rescheduledInstant: "2026-07-20T09:30:00.001Z",
    })).toThrow(TypeError);
  });

  test("authenticates party-size replacement and preserves the prior aggregate", () => {
    const original = api.createBooking(bookingInput("CONFIRMED", {
      bookingId: "booking-party-size",
      partySize: 2,
      allocations: [{ ...allocation(), quantity: 2 }],
    }));
    const replacement = [{
      ...allocation("allocation-party-size-replacement"),
      quantity: 4,
    }];

    const changed = api.changeBookingPartySize(original, {
      allocations: replacement,
      changedInstant: "2026-07-16T00:01:00.000Z",
      partySize: 4,
    });

    expect(api.requireCreatedBookingTransition(changed)).toBe(changed);
    expect(changed).toMatchObject({
      booking: { partySize: 4 },
      inventoryAction: {
        kind: "REPLACE",
        previousAllocations: [{
          bookingAllocationId: "allocation-one",
          quantity: 2,
        }],
        replacementAllocations: [{
          bookingAllocationId: "allocation-party-size-replacement",
          quantity: 4,
        }],
      },
    });
    expect(changed.booking).not.toBe(original);
    expect(original.partySize).toBe(2);
    expect(original.allocations[0]).toMatchObject({ quantity: 2 });
    expect(changed.booking.policySnapshot).toBe(original.policySnapshot);
    expect(changed.booking.priceSnapshot).toBe(original.priceSnapshot);
    expect(changed.booking.metadata).toBe(original.metadata);
    expect(() => api.requireCreatedBookingTransition({ ...changed }))
      .toThrow(TypeError);
    expect(() => api.changeBookingPartySize(original, {
      allocations: replacement,
      changedInstant: "2026-07-16T00:01:00.000Z",
      partySize: 0,
    })).toThrow(TypeError);
  });

  test("completes and marks no-show only after the booking end", () => {
    const confirmed = api.createBooking(bookingInput("CONFIRMED"));
    expect(() => api.completeBooking(confirmed, {
      completedByPrincipalId: "principal-manager",
      completedInstant: "2026-07-20T10:59:59.999Z",
    })).toThrow(TypeError);
    expect(api.completeBooking(confirmed, {
      completedByPrincipalId: "principal-manager",
      completedInstant: endInstant,
    })).toMatchObject({
      booking: {
        status: "COMPLETED",
        completedByPrincipalId: "principal-manager",
        completedInstant: endInstant,
      },
      inventoryAction: { kind: "RELEASE" },
    });
    expect(api.markBookingNoShow(confirmed, endInstant)).toMatchObject({
      booking: { status: "NO_SHOW" },
      inventoryAction: { kind: "RELEASE" },
    });
  });

  test("forbids every transition from terminal states", () => {
    for (const status of [
      "REJECTED",
      "CANCELLED",
      "EXPIRED",
      "COMPLETED",
      "NO_SHOW",
    ] as const) {
      const terminal = api.createBooking(bookingInput(status));
      expect(() => api.cancelBooking(terminal, {
        cancelledByPrincipalId: "principal-manager",
        cancelledInstant: "2026-07-20T09:00:00.000Z",
        reason: null,
      })).toThrow(TypeError);
    }
  });
});
