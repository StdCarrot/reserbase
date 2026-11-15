import { commonContentionCases } from "@reserbase/testing";

import { museumOrganizationId, museumScopeNodeId } from "../src/admission.ts";
import { createCommonContentionFixture } from "../../shared/test/common-contention.ts";
import {
  fixedAdmission,
  flexibleAdmission,
  museumApi,
  museumHeaders,
  preparedMuseum,
} from "./release-fixture.ts";

export const museumContentionScenarios = commonContentionCases("museum", async (context, id) => {
  const { dataSource, date } = preparedMuseum(context);
  const headers = museumHeaders(context);
  const readHeaders = {
    "x-organization-id": headers["x-organization-id"],
    cookie: headers.cookie,
  };
  const booking = (body: object) => ({ path: museumApi + "/bookings", headers, body });
  const fixed = (partySize: number, occurrenceId = "scheduled-visit") => ({
    command: booking(fixedAdmission("scheduled-visit", partySize, occurrenceId)),
    expectedAllocations: [],
  });
  const guided = (time: number | string) => ({
    command: booking(flexibleAdmission("guided-entry", 3, date, time)),
    expectedAllocations: [{
      requirementId: "guided-entry-requirement", targetIds: ["guided-entry-gate"], quantity: 3,
    }],
  });
  const gallery = {
    command: booking(flexibleAdmission("gallery-entry", 2, date, 10)),
    expectedAllocations: [
      { requirementId: "gallery-entry-requirement", targetIds: ["gallery-entry-gate"], quantity: 2 },
      { requirementId: "gallery-entry-scanner", targetIds: ["gallery-entry-scanner"], quantity: 1 },
    ],
  };
  const resourceSelections = gallery.expectedAllocations.map(({ requirementId, targetIds }) => ({
    requirementId, targetKind: "RESOURCE", targetId: targetIds[0]!,
  }));

  return createCommonContentionFixture(context, id, {
    dataSource,
    organizationId: museumOrganizationId,
    primary: id === "CC-02" ? guided(10) : id === "CC-03" ? gallery : fixed(id === "CC-09" ? 4 : 1),
    capacity: 4,
    locale: "en",
    timeZone: "UTC",
    boundary: {
      overlapping: guided("10:30").command,
      bufferOverlap: guided(11).command,
      touching: guided("11:15"),
    },
    canonical: {
      contenders: [
        booking({ ...gallery.command.body, resourceSelections }),
        booking({ ...gallery.command.body, resourceSelections: [...resourceSelections].reverse() }),
      ],
      expectedKeys: [
        "RESOURCE:gallery-entry-gate:" + date,
        "RESOURCE:gallery-entry-scanner:" + date,
      ],
    },
    unrelated: {
      independentRead: {
        method: "GET",
        path: museumApi + "/availability?" + new URLSearchParams({
          serviceOfferingId: "gallery-entry", startLocalDate: date, endLocalDate: date, durationMinutes: "60",
        }),
        headers: readHeaders,
      },
      independentWrite: gallery,
      sameResourceWrite: fixed(4).command,
    },
    competingTransitions: {
      rescheduleSource: fixed(1, "scheduled-visit-later"),
      scopeNodeId: museumScopeNodeId,
      promoteHeaders: museumHeaders(context, "manager"),
      waitingHeaders: museumHeaders(context, "companion"),
    },
  });
});
