import assert from "node:assert/strict";

import { requireOrganizationContext } from "@reserbase/core";
import { createTypeOrmTenancyRepositories } from "@reserbase/typeorm";
import { REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID } from "@reserbase/server";
import type { DataSource } from "typeorm";

import {
  executeContentionCommand,
  type CommonContentionId,
  type ContentionBookingCommand,
  type ContentionCommand,
  type ContentionFixture,
} from "../../../packages/testing/src/release/contention.js";
import { inspectContentionDatabase } from "../../../packages/testing/src/release/contention-database.js";
import type { ReleaseScenarioContext } from "../../../packages/testing/src/release/scenario-manifest.js";

import { contentionControls } from "./contention-controls.js";
import { contentionInterruption } from "./contention-interruption.js";

type ContentionFixtureOptions = Readonly<{
  dataSource: DataSource;
  organizationId: string;
  primary: ContentionBookingCommand;
  capacity: number;
  locale?: string;
  timeZone?: string;
  boundary?: ContentionFixture["boundary"];
  canonical?: Omit<NonNullable<ContentionFixture["canonical"]>, "readAcquisitions">;
  unrelated?: ContentionFixture["unrelated"];
  series?: ContentionFixture["series"];
  competingTransitions?: Readonly<{
    readonly rescheduleSource: ContentionBookingCommand;
    readonly scopeNodeId: string;
    readonly promoteHeaders: HeadersInit;
    readonly waitingHeaders?: HeadersInit;
  }>;
}>;

function bookingPayload(command: ContentionCommand) {
  const value = command.body;
  assert(value !== null && typeof value === "object" && "requestedTime" in value && "serviceOfferingId" in value);
  return value as {
    serviceOfferingId: string;
    requestedTime: Record<string, unknown>;
    resourceSelections?: unknown;
  };
}

async function createFixtureBooking(
  origin: string,
  booking: ContentionBookingCommand,
  idempotencyKey: string,
) {
  const result = await executeContentionCommand(origin, { ...booking.command, idempotencyKey });
  assert.equal(result.status, 201, `Fixture booking failed: ${String(result.body.code ?? "no code")}`);
  assert.equal(typeof result.body.bookingId, "string");
  return result.body.bookingId as string;
}

async function transitionsFixture(
  context: ReleaseScenarioContext,
  options: ContentionFixtureOptions,
) {
  const config = options.competingTransitions;
  assert(config, "The vertical has no competing-transition configuration");
  const primary = options.primary.command;
  const first = await createFixtureBooking(context.origin, options.primary, "contention-transition-cancel");
  const size = await createFixtureBooking(context.origin, options.primary, "contention-transition-party");
  const moving = await createFixtureBooking(context.origin, config.rescheduleSource, "contention-transition-move");
  const booking = bookingPayload(primary);
  const { requestedTime } = booking;
  const waitlistTarget = requestedTime.kind === "FIXED_OCCURRENCE"
    ? {
        kind: "FIXED_OCCURRENCE",
        serviceOfferingId: booking.serviceOfferingId,
        scopeNodeId: config.scopeNodeId,
        occurrenceId: requestedTime.occurrenceId,
        bookingSeriesId: null,
        recurrenceId: null,
        capacityState: "FINITE",
      }
    : {
        ...requestedTime,
        serviceOfferingId: booking.serviceOfferingId,
        scopeNodeId: config.scopeNodeId,
        resourcePreferences: Array.isArray(booking.resourceSelections)
          ? booking.resourceSelections.map(({ targetKind, targetId }) => ({ targetKind, targetId }))
          : [],
      };
  const { dataSource, organizationId } = options;
  await createTypeOrmTenancyRepositories(dataSource).policyAssignments.put(
    requireOrganizationContext({
      organizationId, principal: { kind: "anonymous" }, permissions: [],
      requestId: "contention-transition-waitlist-policy", locale: "en", timeZone: "UTC",
    }),
    {
      owner: { organizationId, kind: "OFFERING", ownerId: booking.serviceOfferingId },
      policyKey: "waitlist",
      value: { state: "VALUE", value: "MANUAL" },
    },
  );
  const waitlist = await executeContentionCommand(context.origin, {
    path: primary.path.replace(/\/bookings$/u, "/waitlist"),
    headers: config.waitingHeaders ?? primary.headers,
    body: { target: waitlistTarget, quantity: 1 },
    idempotencyKey: "contention-transition-wait",
  });
  assert(waitlist.status >= 200 && waitlist.status < 300, `Fixture waitlist join failed: ${String(waitlist.body.code ?? "no code")}`);
  assert.equal(waitlist.body.promotionPolicy, "MANUAL");
  const waitlistId = waitlist.body.waitlistEntryId;
  assert.equal(typeof waitlistId, "string");
  return [{
    kind: "CANCEL",
    bookingId: first,
    command: {
      path: `${primary.path}/${encodeURIComponent(first)}/cancel`,
      headers: primary.headers,
      body: { reason: null },
    },
  }, {
    kind: "PARTY_SIZE",
    bookingId: size,
    command: {
      path: `${primary.path}/${encodeURIComponent(size)}/party-size`,
      headers: primary.headers,
      body: { partySize: 2, resourceSelections: booking.resourceSelections ?? [] },
    },
  }, {
    kind: "RESCHEDULE",
    bookingId: moving,
    command: {
      path: `${primary.path}/${encodeURIComponent(moving)}/reschedule`,
      headers: primary.headers,
      body: { requestedTime, resourceSelections: booking.resourceSelections ?? [] },
    },
  }, {
    kind: "PROMOTE",
    command: {
      path: primary.path.replace(/\/bookings$/u, `/waitlist/${encodeURIComponent(waitlistId as string)}/promote`),
      headers: config.promoteHeaders,
    },
  }] as const;
}

export async function createCommonContentionFixture(
  context: ReleaseScenarioContext,
  id: CommonContentionId,
  options: ContentionFixtureOptions,
): Promise<ContentionFixture> {
  const { dataSource, organizationId } = options;
  const controls = contentionControls(context);
  const inspect = () => inspectContentionDatabase(dataSource, organizationId);
  const fixture: ContentionFixture = {
    primary: options.primary,
    capacity: options.capacity,
    inspect,
    controls,
    ...(options.locale === undefined ? {} : { locale: options.locale }),
    ...(options.timeZone === undefined ? {} : { timeZone: options.timeZone }),
    ...(options.boundary === undefined ? {} : { boundary: options.boundary }),
    ...(options.unrelated === undefined ? {} : { unrelated: options.unrelated }),
    ...(options.series === undefined ? {} : { series: options.series }),
    ...(id === "CC-10" ? { transitions: await transitionsFixture(context, options) } : {}),
  };

  if (id === "CC-03") {
    const canonical = options.canonical;
    assert(canonical, "The vertical has no canonical guard scenario");
    const keys = ["cc03-0", "cc03-1"];
    await controls.armCanonicalGuards(keys);
    return {
      ...fixture,
      canonical: { ...canonical, readAcquisitions: () => controls.guardAcquisitions(keys) },
    };
  }
  if (id === "CC-07" || id === "CC-08") {
    return {
      ...fixture,
      interrupt: contentionInterruption(fixture, {
        origin: () => context.origins[0]!,
        processId: () => context.originProcessId(0),
        directory: context.interruptionDirectories[0]!,
        interrupt: () => context.interruptOrigin(0),
        replace: () => context.replaceOrigin(0),
      }),
    };
  }
  if (id === "CC-09") {
    await dataSource.getRepository("ReserbasePrincipal").createQueryBuilder()
      .insert().values({
        kind: "principal",
        principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
      }).orIgnore().execute();
    const expiredBookingId = await createFixtureBooking(context.origin, options.primary, "contention-expired-hold");
    const { databaseInstant } = await inspect();
    const timestamp = Date.parse(databaseInstant);
    // Establish a retained hold with a past expiration. The replacement and
    // both cleanup invocations use the normal public or job entry points.
    await dataSource.getRepository("ReserbaseBooking").update(
      { organizationId, bookingId: expiredBookingId },
      {
        status: "HOLD",
        createdAt: new Date(timestamp - 2_000),
        holdExpiresAt: new Date(timestamp - 1_000),
      },
    );
    return { ...fixture, expiry: { expiredBookingId, cleanup: controls.runExpiredHoldCleanup } };
  }
  return fixture;
}
