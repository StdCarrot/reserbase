import {
  commonContentionIds,
  runContentionCase,
  type CommonContentionId,
  type ContentionBookingCommand,
} from "../../../packages/testing/src/release/contention.ts";
import type { ReleaseScenarioCase, ReleaseScenarioContext } from "@reserbase/testing";

import { createCommonContentionFixture } from "../../shared/test/common-contention.ts";
import { clinicIds as id, clinicOffering, seedClinic } from "../src/release-clinic.ts";
import { createClinicHost } from "../src/reserbase.ts";
import { clinicDate, clinicHeaders, clinicTime, issueClinicSession } from "./release-scenarios.ts";

const api = "/api/reserbase/v1";

async function run(context: ReleaseScenarioContext, contentionId: CommonContentionId) {
  const host = createClinicHost(context.env);
  const capacity = contentionId === "CC-10" ? 2 : 1;
  try {
    await host.migrateDataSource();
    await seedClinic(host.dataSource, { primaryCapacity: capacity, reserveExaminationRoom: contentionId === "CC-03" });
    const date = await clinicDate(host);
    const actor = await issueClinicSession(host);
    const admin = await issueClinicSession(host, id.admin);
    const waiting = await issueClinicSession(host, id.alternateCustomer);
    function booking(time: string, minutes = 30, specialty: string = id.cardiology, practitioner: string = id.cardiologist): ContentionBookingCommand {
      const serviceOfferingId = clinicOffering(specialty);
      const requirementId = `${serviceOfferingId}-practitioner`;
      return {
        command: {
          path: api + "/bookings",
          headers: clinicHeaders(actor),
          body: {
            serviceOfferingId,
            requestedTime: { kind: "ON_DEMAND", timeZone: "UTC", ...clinicTime(date, time, minutes) },
            partySize: 1,
            participantIds: [],
            resourceSelections: [{ requirementId, targetKind: "RESOURCE", targetId: practitioner }],
            extensionData: { clinic: { specialtyId: specialty, practitionerId: practitioner } },
          },
        },
        expectedAllocations: [{ requirementId, targetIds: [practitioner], quantity: 1 }],
      };
    }
    const practitionerBooking = booking("00:00");
    const roomSelection = {
      requirementId: `${clinicOffering(id.cardiology)}-room`,
      targetKind: "RESOURCE",
      targetId: id.examinationRoom,
    };
    const { resourceSelections, ...bookingFields } = practitionerBooking.command.body as Record<string, unknown> & {
      resourceSelections: readonly { requirementId: string; targetKind: string; targetId: string }[];
    };
    const selections = [...resourceSelections, roomSelection];
    const overnight: ContentionBookingCommand = {
      command: { ...practitionerBooking.command, body: { ...bookingFields, resourceSelections: selections } },
      expectedAllocations: [
        ...practitionerBooking.expectedAllocations,
        { requirementId: roomSelection.requirementId, targetIds: [id.examinationRoom], quantity: 1 },
      ],
    };
    const reordered = { ...bookingFields, resourceSelections: [...selections].reverse() };
    const prior = new Date(`${date}T00:00:00.000Z`);
    prior.setUTCDate(prior.getUTCDate() - 1);
    const priorDate = prior.toISOString().slice(0, 10);
    const fixture = await createCommonContentionFixture(context, contentionId, {
      dataSource: host.dataSource, organizationId: id.organization, capacity,
      primary: contentionId === "CC-03" ? overnight : booking("09:10", contentionId === "CC-02" ? 60 : 30),
      locale: "en", timeZone: "UTC",
      boundary: { overlapping: booking("09:40").command, bufferOverlap: booking("10:10").command, touching: booking("10:40") },
      canonical: {
        contenders: [overnight.command, { ...overnight.command, body: reordered }],
        expectedKeys: [id.cardiologist, id.examinationRoom].sort()
          .flatMap((resourceId) => [priorDate, date].map((day) => `RESOURCE:${resourceId}:${day}`)),
      },
      unrelated: {
        independentRead: {
          path: api + "/availability?" + new URLSearchParams({
            serviceOfferingId: clinicOffering(id.general), startLocalDate: date, endLocalDate: date, durationMinutes: "30",
          }),
          method: "GET",
          headers: clinicHeaders(actor),
        },
        independentWrite: booking("09:10", 30, id.general, id.generalist),
        sameResourceWrite: booking("09:40").command,
      },
      competingTransitions: {
        rescheduleSource: booking("12:10"), scopeNodeId: id.site,
        waitingHeaders: clinicHeaders(waiting), promoteHeaders: clinicHeaders(admin),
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

export const clinicContention: readonly ReleaseScenarioCase[] = commonContentionIds("clinic").map((id) => ({
  id, surface: "contention", run: (context) => run(context, id),
}));
