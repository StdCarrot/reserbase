import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import {
  createOfferingAssignmentPolicy,
  createResourceRequirement,
  createSchedule,
  createScheduleOwnerReference,
  requireOrganizationContext,
} from "@reserbase/core";
import {
  createTypeOrmResourceRequirementRepository,
  createTypeOrmScheduleRepository,
  readDatabaseTime,
} from "@reserbase/typeorm";

import { commonContentionCases } from "../../../packages/testing/src/release/contention-cases.js";
import type { ContentionBookingCommand } from "../../../packages/testing/src/release/contention.js";
import type { ReleaseScenarioContext } from "../../../packages/testing/src/release/scenario-manifest.js";
import { createCommonContentionFixture } from "../../shared/test/common-contention.js";
import {
  eligibleStylistId,
  ineligibleStylistId,
  offeringId,
  organizationId,
  poolId,
  requirementId,
  salonScopeId,
  type SalonMode,
} from "../src/catalog.js";
import type { seedSalon, SalonActor } from "./release-fixture.js";

type SalonFixture = Awaited<ReturnType<typeof seedSalon>>;
const api = "/api/reserbase/v1";

function headers(fixture: SalonFixture, actor: SalonActor) {
  const session = fixture.tokens.get(actor);
  assert(session);
  const csrf = randomUUID();
  return {
    "x-organization-id": organizationId,
    "cookie": `__Host-reserbase_session=${session}; __Host-reserbase.csrf=${csrf}`,
    "x-csrf-token": csrf,
  };
}

function duration(startInstant: string) {
  return new Date(Date.parse(startInstant) + 3_600_000).toISOString();
}

function command(
  fixture: SalonFixture,
  mode: SalonMode,
  startInstant: string,
  stylistId = eligibleStylistId as string,
): ContentionBookingCommand {
  const deferred = mode === "deferred";
  return {
    command: {
      path: `${api}/bookings`,
      headers: headers(fixture, "administrator"),
      body: {
        serviceOfferingId: offeringId(mode),
        requestedTime: {
          kind: "ON_DEMAND", startInstant, endInstant: duration(startInstant), timeZone: "UTC",
        },
        partySize: 1,
        participantIds: [],
        resourceSelections: deferred ? [] : [{
          requirementId: requirementId(mode), targetKind: "RESOURCE", targetId: stylistId,
        }],
      },
    },
    expectedAllocations: [{ requirementId: requirementId(mode), targetIds: [deferred ? poolId : stylistId], quantity: 1 }],
  };
}

export function salonCommonContentionCases(
  fixtureFor: (context: ReleaseScenarioContext) => SalonFixture,
) {
  return commonContentionCases("salon", async (context, id) => {
    const fixture = fixtureFor(context);
    const dataSource = fixture.host.dataSource;
    const day = await readDatabaseTime(dataSource.manager);
    day.setUTCDate(day.getUTCDate() + 14);
    const previousDay = new Date(day.getTime() - 86_400_000).toISOString().slice(0, 10);
    const date = day.toISOString().slice(0, 10);
    const instant = (time: string) => `${date}T${time}:00.000Z`;
    const selected = (time: string) => command(fixture, "selected", instant(time));
    const actor = requireOrganizationContext({
      organizationId,
      principal: { kind: "principal", principalId: "administrator" },
      locale: "en",
      timeZone: "UTC",
      permissions: [],
      requestId: "salon-contention-fixture",
    });

    if (id === "CC-02" || id === "CC-03") {
      const midnight = id === "CC-03";
      const operatingSchedule = createSchedule({
        timeZone: "UTC",
        rules: [{
          weekdays: [1, 2, 3, 4, 5, 6, 7],
          intervals: [{ startTime: midnight ? "00:00" : "10:00", endTime: midnight ? "02:00" : "18:00" }],
        }],
        exceptions: [],
        startIncrementMinutes: 30,
        duration: { kind: "FIXED", minutes: 60 },
        setupBufferMinutes: midnight ? 40 : 15,
        cleanupBufferMinutes: 15,
        leadTimeMinutes: 0,
        bookingHorizonMinutes: 525_600,
      });
      const schedules = createTypeOrmScheduleRepository(dataSource);
      await schedules.replace(actor, createScheduleOwnerReference({ kind: "RESOURCE", ownerId: eligibleStylistId }), operatingSchedule);
      await schedules.replace(actor, createScheduleOwnerReference({ kind: "OFFERING", ownerId: offeringId("selected") }), operatingSchedule);
    }
    if (id === "CC-10") {
      await dataSource.getRepository("ReserbaseResource").update(
        { organizationId, resourceId: eligibleStylistId },
        { capacityValue: 2 },
      );
    }
    if (id === "CC-12") {
      const sharedOffering = offeringId("selected");
      await createTypeOrmResourceRequirementRepository(dataSource).replace(
        actor,
        createOfferingAssignmentPolicy({ organizationId, serviceOfferingId: sharedOffering, assignmentPolicy: "ASSIGN_AT_HOLD" }),
        [createResourceRequirement({
          organizationId,
          serviceOfferingId: sharedOffering,
          resourceRequirementId: requirementId("selected"),
          targetKind: "RESOURCE_POOL",
          targetId: poolId,
          resourceCount: 1,
          capacityUnitsPerResource: 1,
          customerSelectionAllowed: true,
          deferredPoolCapacity: 1,
          eligibleResourceIds: [eligibleStylistId, ineligibleStylistId],
        })],
      );
    }

    const primary = id === "CC-03" ? selected("00:00")
      : id === "CC-04" || id === "CC-05" ? command(fixture, "deferred", instant("10:00"))
      : selected("10:00");
    return createCommonContentionFixture(context, id, {
      dataSource,
      organizationId,
      primary,
      capacity: 1,
      locale: "en",
      timeZone: "UTC",
      boundary: {
        overlapping: selected("10:30").command,
        bufferOverlap: selected("11:00").command,
        touching: selected("11:30"),
      },
      canonical: {
        contenders: [selected("00:00").command, selected("00:30").command],
        expectedKeys: [previousDay, date].map((day) => `RESOURCE:${eligibleStylistId}:${day}`),
      },
      competingTransitions: {
        rescheduleSource: selected("14:00"),
        scopeNodeId: salonScopeId,
        promoteHeaders: headers(fixture, "administrator"),
        waitingHeaders: headers(fixture, "customer-three"),
      },
      unrelated: {
        sameResourceWrite: primary.command,
        independentWrite: command(fixture, "selected", instant("10:00"), ineligibleStylistId),
        independentRead: {
          path: `${api}/availability?${new URLSearchParams({
            serviceOfferingId: offeringId("selected"),
            startLocalDate: date,
            endLocalDate: date,
            durationMinutes: "60",
          })}`,
          method: "GET",
          headers: headers(fixture, "administrator"),
        },
      },
    });
  });
}
