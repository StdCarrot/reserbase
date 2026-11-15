import {
  commonContentionIds,
  runContentionCase,
  type CommonContentionId,
  type ContentionBookingCommand,
} from "../../../packages/testing/src/release/contention.ts";
import type { ReleaseScenarioCase, ReleaseScenarioContext } from "@reserbase/testing";

import { createCommonContentionFixture } from "../../shared/test/common-contention.ts";
import { meetingRoomDate, meetingRoomIds as id, meetingRoomTimeZone as timeZone, seedMeetingRoom } from "../src/release-fixture.ts";
import { createMeetingRoomHost } from "../src/reserbase.ts";
import { api, cookieHeaders, issueMeetingRoomSession, meetingRoomBooking } from "./release-scenarios.ts";

async function run(context: ReleaseScenarioContext, contentionId: CommonContentionId) {
  const host = createMeetingRoomHost(context.env);
  const capacity = contentionId === "CC-10" ? 2 : 1;
  try {
    await host.migrateDataSource();
    await seedMeetingRoom(host.dataSource, { primaryCapacity: capacity });
    const date = await meetingRoomDate(host.dataSource);
    const actor = await issueMeetingRoomSession(host, id.customer);
    const admin = await issueMeetingRoomSession(host, id.admin);
    const waiting = await issueMeetingRoomSession(host, id.secondCustomer);
    function booking(localTime: string, minutes = 30, offering: string = id.offering, room: string = id.room): ContentionBookingCommand {
      return {
        command: { path: api + "/bookings", headers: cookieHeaders(actor), body: meetingRoomBooking(date, localTime, minutes, offering, room) },
        expectedAllocations: [{ requirementId: `${offering}-room`, targetIds: [room], quantity: 1 }],
      };
    }
    const overnight = meetingRoomBooking(date, "00:00", 30, id.overnightOffering, id.overnightRoom);
    overnight.resourceSelections.push({
      requirementId: `${id.overnightOffering}-companion-room`,
      targetKind: "RESOURCE",
      targetId: id.overnightCompanionRoom,
    });
    const before = new Date(`${date}T00:00:00.000Z`);
    before.setUTCDate(before.getUTCDate() - 1);
    const priorDate = before.toISOString().slice(0, 10);
    const canonicalKeys = [id.overnightRoom, id.overnightCompanionRoom]
      .sort().flatMap((room) => [priorDate, date].map((day) => `RESOURCE:${room}:${day}`));
    const canonicalCommand = { path: api + "/bookings", headers: cookieHeaders(actor), body: overnight };
    const primary = contentionId === "CC-03" ? {
      command: canonicalCommand,
      expectedAllocations: overnight.resourceSelections.map(({ requirementId, targetId }) => ({
        requirementId, targetIds: [targetId], quantity: 1,
      })),
    } : booking("09:10", contentionId === "CC-02" ? 60 : 30);
    const fixture = await createCommonContentionFixture(context, contentionId, {
      dataSource: host.dataSource,
      organizationId: id.organization,
      primary, capacity, locale: "en", timeZone,
      boundary: { overlapping: booking("09:40").command, bufferOverlap: booking("10:10").command, touching: booking("10:40") },
      canonical: {
        contenders: [canonicalCommand, { ...canonicalCommand, body: { ...overnight, resourceSelections: [...overnight.resourceSelections].reverse() } }],
        expectedKeys: canonicalKeys,
      },
      unrelated: {
        independentRead: {
          path: api + "/availability?" + new URLSearchParams({
            serviceOfferingId: id.alternateOffering, startLocalDate: date, endLocalDate: date, durationMinutes: "30",
          }),
          method: "GET",
          headers: cookieHeaders(actor),
        },
        independentWrite: booking("09:10", 30, id.alternateOffering, id.alternateRoom),
        sameResourceWrite: booking("09:40").command,
      },
      competingTransitions: {
        rescheduleSource: booking("12:10"),
        scopeNodeId: id.location,
        waitingHeaders: cookieHeaders(waiting),
        promoteHeaders: cookieHeaders(admin),
      },
    });
    await runContentionCase({
      ...context, id: contentionId,
      applicationProcessIds: context.origins.map((_, index) => context.originProcessId(index)),
    }, () => Promise.resolve(fixture));
  } finally {
    if (host.dataSource.isInitialized) await host.dataSource.destroy();
  }
}

export const meetingRoomContention: readonly ReleaseScenarioCase[] = commonContentionIds("meeting-room").map((id) => ({
  id, surface: "contention", run: (context) => run(context, id),
}));
