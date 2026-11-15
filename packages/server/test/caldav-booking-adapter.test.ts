import {
  createOrganizationOperationScope,
  requireUtcInstant,
  requireOrganizationContext,
} from "@reserbase/core";
import { describe, expect, test, vi } from "vitest";

import type {
  AuthorizedCoreOperationServices,
} from "../src/operations/core-operation-services.js";
import {
  CORE_OPERATION_CATALOG,
  CORE_OPERATION_IDEMPOTENCY_REQUIREMENTS,
  CORE_OPERATION_IDS,
  createAuthorizedCalDavBookingOperations,
  createCalDavBookingAdapter,
} from "../src/index.js";

const auth = Object.freeze({
  credentialId: "caldav-credential-1",
  organizationId: "organization-1",
  principalId: "principal-1",
  scopes: Object.freeze(["calendar:read", "calendar:write"] as const),
});

const context = Object.freeze({
  locale: "en",
  organizationId: "organization-1",
  permissions: Object.freeze([
    Object.freeze({ permissionId: "reserbase.booking.create" }),
    Object.freeze({ permissionId: "reserbase.booking.manage" }),
  ]),
  principal: Object.freeze({
    kind: "principal" as const,
    principalId: "principal-1",
  }),
  requestId: "caldav-request-1",
  timeZone: "UTC",
});

function operations() {
  return {
    "booking.create": vi.fn(async () => Object.freeze({
      category: "CREATED" as const,
      payload: Object.freeze({ bookingId: "booking-1" }),
    })),
    "booking.reschedule": vi.fn(async () => Object.freeze({
      category: "VALUE" as const,
      payload: Object.freeze({ bookingId: "booking-1" }),
    })),
    "booking.cancel": vi.fn(async () => Object.freeze({
      category: "EMPTY" as const,
      payload: null,
    })),
  } as unknown as AuthorizedCoreOperationServices;
}

const mutation = Object.freeze({
  endInstant: "2026-08-01T10:00:00.000Z",
  idempotencyKey: "caldav-operation-key",
  partySize: 1,
  participantIds: Object.freeze(["principal-1"]),
  resourceSelections: Object.freeze([Object.freeze({
    requirementId: "room-requirement",
    targetId: "room-1",
    targetKind: "RESOURCE" as const,
  })]),
  sequence: 0,
  serviceOfferingId: "offering-1",
  startInstant: "2026-08-01T09:00:00.000Z",
  summary: "Room booking",
  timeZone: "UTC",
  uid: "calendar-booking-1@example.test",
});
const davRequest = new Request("https://example.test/reserbase/dav", {
  method: "PUT",
});

describe("CalDAV booking operation adapter", () => {
  test("authorizes the exact shared definition before invoking a booking service", async () => {
    const authorize = vi.fn(async () => createOrganizationOperationScope(
      requireOrganizationContext(context),
    ));
    const create = vi.fn(async () => Object.freeze({
      category: "CREATED" as const,
      payload: Object.freeze({ bookingId: "booking-1" }),
    }));
    const registry = createAuthorizedCalDavBookingOperations({
      authorization: { authorize },
      services: {
        create,
        reschedule: vi.fn(async () => Object.freeze({
          category: "VALUE" as const,
          payload: Object.freeze({ bookingId: "booking-1" }),
        })),
        cancel: vi.fn(async () => Object.freeze({
          category: "EMPTY" as const,
          payload: null,
        })),
      },
    });
    const invocation = {
      context,
      target: {
        visibleServiceOfferingId: "offering-1",
      },
      arguments: [{ serviceOfferingId: "offering-1" }],
    };

    await expect(registry["booking.create"](invocation as never)).resolves
      .toMatchObject({ payload: { bookingId: "booking-1" } });
    expect(authorize).toHaveBeenCalledWith(
      context,
      CORE_OPERATION_CATALOG.find(({ operationId }) => (
        operationId === "booking.create"
      )),
      invocation.target,
    );
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: "organization-1",
        principal: context.principal,
      }),
      invocation.arguments[0],
    );

    authorize.mockRejectedValueOnce(new Error("denied"));
    await expect(registry["booking.create"](invocation as never))
      .rejects.toThrow("denied");
    expect(create).toHaveBeenCalledOnce();
  });

  test("does not add a calendar mutation or change booking idempotency truth", () => {
    expect(CORE_OPERATION_IDS.some((operationId) => (
      operationId.toLowerCase().includes("calendar")
      || operationId.toLowerCase().includes("caldav")
    ))).toBe(false);
    expect(CORE_OPERATION_CATALOG.filter(({ operationId }) => (
      [
        "booking.create",
        "booking.reschedule",
        "booking.cancel",
      ].includes(operationId)
    )).map(({ operationId, mutation }) => ({
      idempotencyRequired:
        CORE_OPERATION_IDEMPOTENCY_REQUIREMENTS[
          operationId as keyof typeof CORE_OPERATION_IDEMPOTENCY_REQUIREMENTS
        ],
      mutation,
      operationId,
    }))).toEqual([
      {
        idempotencyRequired: true,
        mutation: true,
        operationId: "booking.create",
      },
      {
        idempotencyRequired: true,
        mutation: true,
        operationId: "booking.reschedule",
      },
      {
        idempotencyRequired: true,
        mutation: true,
        operationId: "booking.cancel",
      },
    ]);
  });

  test("rejects an operation context that does not match the DAV credential", async () => {
    const adapter = createCalDavBookingAdapter({
      operations: operations(),
      requestContext: () => ({
        ...context,
        organizationId: "organization-2",
      }),
    });

    await expect(adapter.create({
      auth,
      command: mutation,
      request: davRequest,
    })).rejects.toThrow(
      "CalDAV authentication and operation context do not match",
    );
  });

  test("reuses create, reschedule, and cancel operation definitions", async () => {
    const registry = operations();
    const adapter = createCalDavBookingAdapter({
      operations: registry,
      requestContext: () => context,
    });

    await expect(adapter.create({
      auth,
      command: mutation,
      request: davRequest,
    })).resolves.toEqual({ bookingId: "booking-1" });
    expect(registry["booking.create"]).toHaveBeenCalledWith({
      context,
      target: {
        resourceIds: ["room-1"],
        visibleServiceOfferingId: "offering-1",
      },
      arguments: [expect.objectContaining({
        idempotencyKey: "caldav-operation-key",
        requestedTime: {
          kind: "ON_DEMAND",
          startInstant: "2026-08-01T09:00:00.000Z",
          endInstant: "2026-08-01T10:00:00.000Z",
          timeZone: "UTC",
        },
      })],
    });

    await expect(adapter.reschedule({
      auth,
      command: { ...mutation, bookingId: "booking-1", sequence: 1 },
      request: davRequest,
    })).resolves.toEqual({ bookingId: "booking-1" });
    expect(registry["booking.reschedule"]).toHaveBeenCalledWith({
      context,
      target: {
        bookingId: "booking-1",
        resourceIds: ["room-1"],
      },
      arguments: [expect.objectContaining({
        bookingId: "booking-1",
        idempotencyKey: "caldav-operation-key",
      })],
    });

    await adapter.cancel({
      auth,
      command: {
        bookingId: "booking-1",
        idempotencyKey: "caldav-operation-key",
      },
      request: davRequest,
    });
    expect(registry["booking.cancel"]).toHaveBeenCalledWith({
      context,
      target: { bookingId: "booking-1" },
      arguments: [{
        bookingId: "booking-1",
        idempotencyKey: "caldav-operation-key",
        reason: null,
      }],
    });
  });
});

test("maps explicit fixed occurrences through the tenant and exact calendar interval", async () => {
  const handlers = operations();
  const resolveOccurrence = vi.fn(async () => ({
    organizationId: "organization-1",
    occurrenceId: "occurrence-1",
    serviceOfferingId: "offering-1",
    startInstant: requireUtcInstant(mutation.startInstant),
    endInstant: requireUtcInstant(mutation.endInstant),
    state: "PUBLISHED" as const,
  }));
  const adapter = createCalDavBookingAdapter({
    operations: handlers,
    requestContext: () => context,
    resolveOccurrence,
  });
  await adapter.create({
    auth,
    request: davRequest,
    command: { ...mutation, occurrenceId: "occurrence-1" },
  });
  expect(resolveOccurrence).toHaveBeenCalledWith(
    expect.objectContaining({ organizationId: "organization-1" }),
    "occurrence-1",
  );
  expect(handlers["booking.create"]).toHaveBeenCalledWith(expect.objectContaining({
    arguments: [expect.objectContaining({
      requestedTime: {
        kind: "FIXED_OCCURRENCE",
        occurrenceId: "occurrence-1",
        expectedInterval: { startInstant: mutation.startInstant, endInstant: mutation.endInstant },
      },
    })],
  }));
  await expect(adapter.reschedule({
    auth,
    request: davRequest,
    command: {
      ...mutation,
      bookingId: "booking-1",
      occurrenceId: "occurrence-1",
      startInstant: "2026-08-01T09:01:00.000Z",
    },
  })).rejects.toThrow("CalDAV occurrence does not match the requested booking");
  expect(handlers["booking.reschedule"]).not.toHaveBeenCalled();
});
