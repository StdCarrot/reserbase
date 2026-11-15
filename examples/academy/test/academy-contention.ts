import type { DataSource } from "typeorm";
import type { ReleaseScenarioCase, ReleaseScenarioContext } from "@reserbase/testing";

import { commonContentionCases } from "../../../packages/testing/src/release/contention-cases.js";
import { createCommonContentionFixture } from "../../shared/test/common-contention.js";

import { academyCatalog, academyOccurrenceId } from "../src/catalog.js";
import { createAcademyProductionHost } from "../src/reserbase.js";
import { academyContentionHeaders, academyFixture, academySeriesPayload } from "./release-scenarios.js";

const { organizationId, offeringId, scienceOfferingId, scopeNodeId, classroomId, instructorId } = academyCatalog;
const api = "/api/reserbase/v1";
const fixtureDatabases = new WeakMap<ReleaseScenarioContext, DataSource>();

const commonCases = commonContentionCases("academy", async (context, id) => {
  const host = createAcademyProductionHost(context.env);
  const dataSource = await host.initializeDataSource();
  fixtureDatabases.set(context, dataSource);
  const { dates } = academyFixture(context);
  const primaryDate = dates[0]!;
  const headers = academyContentionHeaders(context);
  const readHeaders = new Headers(headers);
  readHeaders.delete("origin");
  const selectors = [classroomId, instructorId].map((targetId) => ({
    requirementId: `${targetId}-required`,
    targetKind: "RESOURCE",
    targetId,
  }));
  const book = (
    occurrenceId: string,
    partySize = 1,
    serviceOfferingId: string = offeringId,
    resourceSelections: readonly unknown[] = [],
  ) => ({
    path: `${api}/bookings`,
    headers,
    body: {
      serviceOfferingId,
      requestedTime: { kind: "FIXED_OCCURRENCE", occurrenceId },
      partySize,
      participantIds: [],
      resourceSelections,
    },
  });
  const expectedAllocations = [classroomId, instructorId].map((targetId) => ({
    requirementId: `${targetId}-required`, targetIds: [targetId], quantity: 1,
  }));
  const primary = { command: book(academyOccurrenceId(0)), expectedAllocations };

  return createCommonContentionFixture(context, id, {
    dataSource,
    organizationId,
    capacity: 2,
    primary,
    timeZone: "UTC",
    locale: "en",
    canonical: {
      contenders: [
        book(academyOccurrenceId(0), 1, offeringId, selectors),
        book(academyOccurrenceId(0), 1, offeringId, [...selectors].reverse()),
      ],
      expectedKeys: [classroomId, instructorId].map((id) => `RESOURCE:${id}:${primaryDate}`),
    },
    competingTransitions: {
      rescheduleSource: { command: book(academyOccurrenceId(1)), expectedAllocations },
      scopeNodeId,
      promoteHeaders: academyContentionHeaders(context, "manager"),
      waitingHeaders: academyContentionHeaders(context, "oldest"),
    },
    series: {
      contender: { command: book(academyOccurrenceId(1), 2), expectedAllocations },
      request: { path: `${api}/booking-series`, headers, body: academySeriesPayload(dates) },
    },
    unrelated: {
      independentRead: {
        method: "GET",
        headers: readHeaders,
        path: `${api}/availability?serviceOfferingId=${scienceOfferingId}&startLocalDate=${primaryDate}&endLocalDate=${primaryDate}&durationMinutes=60`,
      },
      independentWrite: {
        command: book("science-occurrence-1", 1, scienceOfferingId),
        expectedAllocations: [{ requirementId: "science-room-required", targetIds: ["science-room"], quantity: 1 }],
      },
      sameResourceWrite: book(academyOccurrenceId(0), 2),
    },
  });
});

export const academyCommonContention: readonly ReleaseScenarioCase[] = commonCases.map((scenario) => ({
  ...scenario,
  async run(context: ReleaseScenarioContext) {
    try {
      await scenario.run(context);
    } finally {
      const dataSource = fixtureDatabases.get(context);
      if (dataSource?.isInitialized) await dataSource.destroy();
      fixtureDatabases.delete(context);
    }
  },
}));
