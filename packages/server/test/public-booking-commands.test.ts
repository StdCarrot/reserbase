import { describe, expect, test } from "vitest";
import { requireUtcInstant } from "@reserbase/core";

import {
  createPublicBookingApproveCommand,
  createPublicBookingAssignCommand,
  createPublicBookingCancelCommand,
  createPublicBookingCompleteCommand,
  createPublicBookingCreateCommand,
  createPublicBookingNoShowCommand,
  createPublicBookingPartySizeCommand,
  createPublicBookingReassignCommand,
  createPublicBookingRejectCommand,
  createPublicBookingRescheduleCommand,
  createPublicBookingSeriesCreateCommand,
  createPublicBookingSeriesForwardSplitCommand,
  createPublicBookingSeriesOccurrenceEditCommand,
  createPublicBookingSeriesWholeEditCommand,
} from "../src/index.js";

const selection = Object.freeze({
  requirementId: "requirement-1",
  targetId: "resource-1",
  targetKind: "RESOURCE" as const,
});
const requestedTime = Object.freeze({
  kind: "ON_DEMAND" as const,
  startInstant: "2026-08-01T09:00:00.000Z",
  endInstant: "2026-08-01T10:00:00.000Z",
  timeZone: "Asia/Seoul",
});

const forbiddenFields = [
  "organizationId",
  "actorPrincipalId",
  "createdByPrincipalId",
  "policySnapshot",
  "priceSnapshot",
  "unmetRequirements",
  "holdExpiresInstant",
  "allocations",
  "auditEntryId",
  "status",
  "createdInstant",
  "updatedInstant",
] as const;

describe("public booking command DTOs", () => {
  test("accept only caller-owned booking creation values", () => {
    const input = {
      serviceOfferingId: "offering-1",
      requestedTime,
      partySize: 2,
      participantIds: ["participant-1"],
      resourceSelections: [selection],
      idempotencyKey: "booking-key-1",
    };

    const command = createPublicBookingCreateCommand(input);
    expect(command).toEqual(input);
    expect(Object.isFrozen(command)).toBe(true);
    expect(Object.isFrozen(command.participantIds)).toBe(true);
    expect(Object.isFrozen(command.resourceSelections)).toBe(true);

    for (const field of forbiddenFields) {
      expect(() => createPublicBookingCreateCommand({
        ...input,
        [field]: "caller-controlled",
      })).toThrow(/invalid fields/i);
    }
  });

  test("supports fixed occurrences and rejects ambiguous or unsafe input", () => {
    expect(createPublicBookingCreateCommand({
      serviceOfferingId: "offering-1",
      requestedTime: {
        kind: "FIXED_OCCURRENCE",
        occurrenceId: "occurrence-1",
      },
      partySize: 1,
      participantIds: [],
      resourceSelections: [],
      idempotencyKey: "booking-key-2",
    }).requestedTime).toEqual({
      kind: "FIXED_OCCURRENCE",
      occurrenceId: "occurrence-1",
    });

    expect(() => createPublicBookingCreateCommand({
      serviceOfferingId: "offering-1",
      requestedTime: {
        kind: "ON_DEMAND",
        startInstant: "2026-08-01T10:00:00.000Z",
        endInstant: "2026-08-01T09:00:00.000Z",
        timeZone: "Asia/Seoul",
      },
      partySize: 1,
      participantIds: [],
      resourceSelections: [],
      idempotencyKey: "booking-key-3",
    })).toThrow(/ordered/i);

    expect(() => createPublicBookingCreateCommand(new Proxy({}, {}))).toThrow(
      /plain data/i,
    );
  });

  test("normalizes offset-bearing requested times before they enter the booking domain", () => {
    const interval = {
      startInstant: "2026-07-31T23:30:00-09:30",
      endInstant: "2026-08-01T19:00:00.00+09:00",
    };
    const reschedule = (time: unknown) => createPublicBookingRescheduleCommand({
      bookingId: "booking-1", requestedTime: time, resourceSelections: [], idempotencyKey: "key",
    }).requestedTime;
    expect(reschedule({ ...requestedTime, ...interval })).toEqual(requestedTime);
    expect(reschedule({
      kind: "FIXED_OCCURRENCE", occurrenceId: "occurrence-1", expectedInterval: interval,
    })).toEqual({
      kind: "FIXED_OCCURRENCE", occurrenceId: "occurrence-1", expectedInterval: {
        startInstant: requestedTime.startInstant, endInstant: requestedTime.endInstant,
      },
    });
    expect(() => requireUtcInstant(interval.startInstant)).toThrow(TypeError);
    for (const startInstant of [
      "2026-08-01T09:00:00", "2026-02-30T09:00:00+09:00",
      "2026-08-01T09:00:00+24:00", "2026-08-01T09:00:00.0001Z", "0001-01-01T00:00:00+01:00",
    ]) {
      expect(() => reschedule({ ...requestedTime, startInstant })).toThrow(TypeError);
    }
  });

  test("classifies required and optional booking idempotency keys", () => {
    expect(createPublicBookingApproveCommand({
      bookingId: "booking-1",
      requirementId: "approval-1",
      resourceSelections: [],
      idempotencyKey: "approve-key",
    }).idempotencyKey).toBe("approve-key");
    expect(createPublicBookingRejectCommand({
      bookingId: "booking-1",
      reason: "not approved",
      idempotencyKey: "reject-key",
    }).reason).toBe("not approved");
    expect(createPublicBookingRescheduleCommand({
      bookingId: "booking-1",
      requestedTime,
      resourceSelections: [selection],
      idempotencyKey: "reschedule-key",
    }).requestedTime).toEqual(requestedTime);
    expect(createPublicBookingCancelCommand({
      bookingId: "booking-1",
      reason: null,
      idempotencyKey: "cancel-key",
    }).reason).toBeNull();

    expect(createPublicBookingAssignCommand({
      bookingId: "booking-1",
      requirementId: "assignment-1",
      resourceSelections: [selection],
    }).idempotencyKey).toBeNull();
    expect(createPublicBookingReassignCommand({
      bookingId: "booking-1",
      resourceSelections: [selection],
      idempotencyKey: "optional-key",
    }).idempotencyKey).toBe("optional-key");
    expect(createPublicBookingPartySizeCommand({
      bookingId: "booking-1",
      partySize: 3,
      resourceSelections: [],
    }).idempotencyKey).toBeNull();
    expect(createPublicBookingCompleteCommand({ bookingId: "booking-1" }))
      .toEqual({ bookingId: "booking-1", idempotencyKey: null });
    expect(createPublicBookingNoShowCommand({
      bookingId: "booking-1",
      idempotencyKey: "optional-key",
    })).toEqual({ bookingId: "booking-1", idempotencyKey: "optional-key" });
  });

  test("rejects lifecycle timestamps, stored status, allocation, and audit data", () => {
    const factories = [
      () => createPublicBookingApproveCommand({
        bookingId: "booking-1",
        requirementId: "approval-1",
        resourceSelections: [],
        idempotencyKey: "key",
        approvedInstant: "2026-08-01T09:00:00.000Z",
      } as never),
      () => createPublicBookingPartySizeCommand({
        bookingId: "booking-1",
        partySize: 2,
        resourceSelections: [],
        allocations: [],
      } as never),
      () => createPublicBookingCancelCommand({
        bookingId: "booking-1",
        reason: null,
        idempotencyKey: "key",
        auditEntryId: "audit-1",
      } as never),
      () => createPublicBookingCompleteCommand({
        bookingId: "booking-1",
        status: "COMPLETED",
      } as never),
    ];
    for (const factory of factories) {
      expect(factory).toThrow(/invalid fields/i);
    }
  });
});

describe("public booking-series command DTOs", () => {
  const createInput = {
    serviceOfferingId: "offering-1",
    firstLocalDate: "2026-08-03",
    localStartTime: "09:00",
    durationMinutes: 60,
    timeZone: "Asia/Seoul",
    recurrence: {
      frequency: "WEEKLY" as const,
      intervalWeeks: 1,
      byWeekday: [1],
      boundary: { kind: "COUNT" as const, count: 4 },
    },
    exclusionRecurrenceIds: [],
    occurrenceIds: [],
    partySize: 1,
    participantIds: [],
    resourceSelections: [selection],
    idempotencyKey: "series-key",
  };

  test("accepts only public series planning values", () => {
    const command = createPublicBookingSeriesCreateCommand(createInput);
    expect(command).toEqual(createInput);
    expect(Object.isFrozen(command)).toBe(true);
    expect(Object.isFrozen(command.recurrence)).toBe(true);

    for (const field of [
      ...forbiddenFields,
      "bookingSeriesId",
      "bookingIds",
      "occurrences",
      "limits",
    ]) {
      expect(() => createPublicBookingSeriesCreateCommand({
        ...createInput,
        [field]: "caller-controlled",
      })).toThrow(/invalid fields/i);
    }
  });

  test("accepts occurrence, forward, and whole-series edits without server IDs", () => {
    expect(createPublicBookingSeriesOccurrenceEditCommand({
      bookingSeriesId: "series-1",
      selectedRecurrenceId: "20260803T090000[Asia/Seoul]/20260803T000000Z",
      replacement: requestedTime,
      resourceSelections: [selection],
      idempotencyKey: "occurrence-edit-key",
    }).replacement).toEqual(requestedTime);
    expect(createPublicBookingSeriesForwardSplitCommand({
      bookingSeriesId: "series-1",
      selectedRecurrenceId: "20260810T090000[Asia/Seoul]/20260810T000000Z",
      idempotencyKey: "forward-key",
    })).toEqual(expect.objectContaining({ bookingSeriesId: "series-1" }));
    expect(createPublicBookingSeriesWholeEditCommand({
      bookingSeriesId: "series-1",
      durationMinutes: 90,
      resourceSelections: [],
      idempotencyKey: "whole-key",
    }).durationMinutes).toBe(90);

    expect(() => createPublicBookingSeriesForwardSplitCommand({
      bookingSeriesId: "series-1",
      selectedRecurrenceId: "recurrence-1",
      newBookingSeriesId: "caller-series-2",
      idempotencyKey: "forward-key",
    } as never)).toThrow(/invalid fields/i);
  });
});
