import { afterEach, describe, expect, test } from "vitest";

import {
  createMeetingRoomFixture,
  type MeetingRoomFixture,
} from "../src/fixture.js";

const openFixtures = new Set<MeetingRoomFixture>();

afterEach(async () => {
  await Promise.all([...openFixtures].map((fixture) => fixture.close()));
  openFixtures.clear();
});

async function fixture() {
  const created = await createMeetingRoomFixture();
  openFixtures.add(created);
  return created;
}

describe("meeting-room reservation engine evidence", () => {
  test("MR-01 engine evidence: availability aligns to the 09:10 opening", async () => {
    const room = await fixture();

    const availability = await room.availability({
      durationMinutes: 30,
      localDate: "2026-07-20",
    });

    expect(availability.slice(0, 3).map(({ startInstant }) => startInstant))
      .toEqual([
        "2026-07-20T13:10:00.000Z",
        "2026-07-20T13:40:00.000Z",
        "2026-07-20T14:10:00.000Z",
      ]);
    expect(availability.every((candidate) => (
      candidate.displayTimeZone === "America/New_York"
    ))).toBe(true);
    expect(room.evidenceSurface).toBe("ENGINE_EVIDENCE");
  });

  test("MR-02 engine evidence: valid duration reserves and invalid duration leaves no record", async () => {
    const room = await fixture();
    const valid = await room.reserve({
      bookingId: "booking-valid-duration",
      durationMinutes: 60,
      idempotencyKey: "valid-duration",
      meetingPurpose: "Design review",
      startInstant: "2026-07-20T13:10:00.000Z",
    });

    expect(valid).toMatchObject({
      category: "CREATED",
      payload: { status: "CONFIRMED" },
    });
    expect(room.meetingPurpose("booking-valid-duration")).toBe("Design review");
    await expect(room.reserve({
      bookingId: "booking-invalid-duration",
      durationMinutes: 45,
      idempotencyKey: "invalid-duration",
      meetingPurpose: "Invalid",
      startInstant: "2026-07-20T15:10:00.000Z",
    })).rejects.toThrow("Requested duration is not permitted");
    await expect(room.counts()).resolves.toMatchObject({
      allocations: 1,
      bookings: 1,
    });
    expect(room.meetingPurpose("booking-invalid-duration")).toBeNull();
  });

  test("MR-03 and CC-02 engine evidence: buffers conflict while effective boundaries remain half-open", async () => {
    const room = await fixture();
    const availability = await room.availability({
      durationMinutes: 30,
      localDate: "2026-07-20",
    });
    const source = availability.find(({ startInstant }) => (
      startInstant === "2026-07-20T13:10:00.000Z"
    ));
    const boundary = availability.find(({ startInstant }) => (
      startInstant === "2026-07-20T14:10:00.000Z"
    ));
    expect(source?.allocationEndInstant).toBe(boundary?.allocationStartInstant);

    await room.reserve({
      bookingId: "buffer-source",
      durationMinutes: 30,
      idempotencyKey: "buffer-source",
      startInstant: "2026-07-20T13:10:00.000Z",
    });

    await expect(room.reserve({
      bookingId: "buffer-overlap",
      durationMinutes: 30,
      idempotencyKey: "buffer-overlap",
      startInstant: "2026-07-20T13:40:00.000Z",
    })).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    await expect(room.reserve({
      bookingId: "buffer-boundary",
      durationMinutes: 30,
      idempotencyKey: "buffer-boundary",
      startInstant: "2026-07-20T14:10:00.000Z",
    })).resolves.toMatchObject({ category: "CREATED" });
  });

  test("MR-04 and CX-01 engine evidence: manager scope and organization identifiers stay isolated", async () => {
    const room = await fixture();

    await expect(room.managerCanManage("location")).resolves.toBe(true);
    await expect(room.managerCanManage("outside-subtree")).resolves.toBe(false);
    for (const actor of [
      "organizationAdmin",
      "manager",
      "employee",
      "customer",
    ] as const) {
      await expect(room.findRoom(actor)).resolves.toMatchObject({
        resourceId: "meeting-room",
      });
    }
    await expect(room.findRoom("otherOrganizationManager")).resolves.toBeNull();
  });

  test("CX-02 engine evidence: inherited policy states preserve values and sources", async () => {
    const room = await fixture();

    await expect(room.policyAssignment("location", "booking-window"))
      .resolves.toMatchObject({ value: { state: "INHERIT" } });
    await expect(room.resolvePolicy("booking-window", "offering"))
      .resolves.toMatchObject({
        source: { ownerId: "organization-a", ownerKind: "ORGANIZATION" },
        state: "VALUE",
        value: 365,
      });
    await expect(room.resolvePolicy("approval", "offering"))
      .resolves.toMatchObject({
        source: { ownerId: "location", ownerKind: "SCOPE" },
        state: "DISABLED",
      });
    await expect(room.resolvePolicy("capacity-limit", "room"))
      .resolves.toMatchObject({
        source: { ownerId: "meeting-room", ownerKind: "RESOURCE" },
        state: "UNLIMITED",
      });
  });

  test("CX-03 and CC-03 engine evidence: DST candidates and cross-date guards remain unambiguous and canonical", async () => {
    const room = await fixture();
    const timeEvidence = room.timeEvidence();

    expect(timeEvidence.springForwardStarts).toEqual([
      "2026-03-08T07:10:00.000Z",
    ]);
    expect(timeEvidence.fallBackStarts).toEqual([
      "2026-11-01T05:10:00.000Z",
      "2026-11-01T06:10:00.000Z",
    ]);
    expect(timeEvidence.originalInstants).toEqual(timeEvidence.changedDisplayInstants);
    expect(timeEvidence.crossDateGuardKeys.map(({ localDate }) => localDate))
      .toEqual(["2026-07-20", "2026-07-21"]);
  });

  test("MR-05, CC-06, and CC-08 engine evidence: cancellation replay releases inventory once", async () => {
    const room = await fixture();
    await room.reserve({
      bookingId: "cancelled-booking",
      durationMinutes: 30,
      idempotencyKey: "create-cancelled",
      startInstant: "2026-07-20T13:10:00.000Z",
    });
    const cancellation = {
      auditEntryId: "audit-cancellation",
      bookingId: "cancelled-booking",
      idempotencyKey: "cancelled-booking",
      reason: "customer request",
    } as const;

    const [first, replay] = await Promise.all([
      room.cancel(cancellation),
      room.cancel(cancellation),
    ]);
    expect(replay).toEqual(first);
    await expect(room.counts()).resolves.toMatchObject({
      allocations: 1,
      audits: 2,
      bookings: 1,
      idempotencyRecords: 2,
    });
    await expect(room.reserve({
      bookingId: "after-cancellation",
      durationMinutes: 30,
      idempotencyKey: "after-cancellation",
      startInstant: "2026-07-20T13:10:00.000Z",
    })).resolves.toMatchObject({ category: "CREATED" });
  });

  test("CC-01 engine evidence: ten simultaneous requests never exceed room capacity", async () => {
    const room = await fixture();
    const attempts = await Promise.allSettled(Array.from({ length: 10 }, (_, index) => (
      room.reserve({
        bookingId: `contender-${index}`,
        durationMinutes: 30,
        idempotencyKey: `contender-${index}`,
        startInstant: "2026-07-20T13:10:00.000Z",
      })
    )));

    expect(attempts.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    const losers = attempts.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    expect(losers).toHaveLength(9);
    expect(losers.every(({ reason }) => (
      typeof reason === "object"
      && reason !== null
      && "code" in reason
      && reason.code === "INVENTORY_CAPACITY_CONFLICT"
    ))).toBe(true);
    await expect(room.counts()).resolves.toMatchObject({ allocations: 1, bookings: 1 });
  });

  test("CC-04 and CC-05 engine evidence: transient failures retry completely and exhaust with stable contention", async () => {
    const room = await fixture();

    await expect(room.retryEvidence(2)).resolves.toEqual({ attempts: 3, value: "committed" });
    await expect(room.retryEvidence(3)).rejects.toMatchObject({
      code: "INVENTORY_CONTENTION",
      details: { retryable: true },
    });
  });

  test("CC-07 engine evidence: a pre-commit failure leaves no booking, allocation, audit, or idempotency fragment", async () => {
    const room = await fixture();
    await room.reserve({
      auditEntryId: "duplicate-audit",
      bookingId: "first-audit-owner",
      durationMinutes: 30,
      idempotencyKey: "first-audit-owner",
      startInstant: "2026-07-20T13:10:00.000Z",
    });
    const before = await room.counts();

    await expect(room.reserve({
      auditEntryId: "duplicate-audit",
      bookingId: "rolled-back-booking",
      durationMinutes: 30,
      idempotencyKey: "rolled-back-booking",
      startInstant: "2026-07-20T14:10:00.000Z",
    })).rejects.toBeInstanceOf(Error);
    await expect(room.counts()).resolves.toEqual(before);
    await expect(room.bookingStatus("rolled-back-booking")).resolves.toBeNull();
  });

  test("CC-09 and the non-promotion CC-10 engine evidence: expiry and competing transitions preserve capacity", async () => {
    const room = await fixture();
    await room.reserve({
      bookingId: "expired-hold",
      durationMinutes: 30,
      holdExpiresInstant: "2026-07-15T00:00:00.000Z",
      idempotencyKey: "expired-hold",
      startInstant: "2026-07-20T13:10:00.000Z",
      status: "HOLD",
    });
    await room.reserve({
      bookingId: "current-booking",
      durationMinutes: 30,
      idempotencyKey: "current-booking",
      startInstant: "2026-07-20T13:10:00.000Z",
    });
    await expect(room.changePartySize({
      bookingId: "current-booking",
      durationMinutes: 30,
      idempotencyKey: "increase-current",
      partySize: 2,
      startInstant: "2026-07-20T13:10:00.000Z",
    })).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });

    const transitions = await Promise.allSettled([
      room.reschedule({
        bookingId: "current-booking",
        durationMinutes: 30,
        idempotencyKey: "move-current",
        startInstant: "2026-07-20T14:10:00.000Z",
      }),
      room.reserve({
        bookingId: "competing-booking",
        durationMinutes: 30,
        idempotencyKey: "competing-booking",
        startInstant: "2026-07-20T13:10:00.000Z",
      }),
    ]);
    expect(transitions.every(({ status }) => status === "fulfilled")).toBe(true);
    const replacement = {
      bookingId: "competing-booking",
      idempotencyKey: "cancel-competing",
      reason: null,
    } as const;
    const replacementTransitions = await Promise.allSettled([
      room.cancel({
        ...replacement,
        auditEntryId: "audit-cancel-competing",
      }),
      room.reserve({
        bookingId: "successor-booking",
        durationMinutes: 30,
        idempotencyKey: "successor-booking",
        startInstant: "2026-07-20T13:10:00.000Z",
      }),
    ]);
    expect(replacementTransitions.every(({ status }) => status === "fulfilled"))
      .toBe(true);
    await expect(room.activeQuantity("2026-07-20T13:10:00.000Z"))
      .resolves.toBe(1);
  });

  test("CC-12 engine evidence: room-local guard scope is explicit without claiming the exit contention matrix", async () => {
    const room = await fixture();

    expect(room.evidenceLimitations).toContain(
      "CC-12 requires the three-dialect contention matrix",
    );
    expect(room.timeEvidence().crossDateGuardKeys.every(({ targetId }) => (
      targetId === "meeting-room"
    ))).toBe(true);
  });
});
