import assert from "node:assert/strict";

import {
  executeContentionCommand,
  type ContentionCommand,
} from "../../../packages/testing/src/release/contention.js";
import { inspectContentionDatabase } from "../../../packages/testing/src/release/contention-database.js";
import type { ReleaseScenarioContext } from "../../../packages/testing/src/release/scenario-manifest.js";
import { contentionControls } from "../../shared/test/contention-controls.js";
import { academyCatalog, academyOccurrenceId, academyRecurrenceId } from "../src/catalog.js";
import { createAcademyProductionHost } from "../src/reserbase.js";

export async function exerciseCompetingAcademySeries(
  context: ReleaseScenarioContext,
  dates: readonly string[],
  headers: readonly [HeadersInit, HeadersInit],
) {
  const { organizationId, offeringId, classroomId, instructorId } = academyCatalog;
  const resources = [classroomId, instructorId];
  const idempotencyKeys = ["academy-cc-series-one", "academy-cc-series-two"];
  const commands = idempotencyKeys.map((idempotencyKey, firstIndex): ContentionCommand => ({
    path: "/api/reserbase/v1/booking-series",
    headers: headers[firstIndex],
    idempotencyKey,
    body: {
      serviceOfferingId: offeringId,
      firstLocalDate: dates[firstIndex],
      localStartTime: "10:00",
      durationMinutes: 60,
      timeZone: "UTC",
      recurrence: {
        frequency: "WEEKLY",
        intervalWeeks: 1,
        byWeekday: [1],
        boundary: { kind: "COUNT", count: 3 },
      },
      exclusionRecurrenceIds: [],
      occurrenceIds: [firstIndex, firstIndex + 1, firstIndex + 2].map(academyOccurrenceId),
      partySize: 2,
      participantIds: [],
      resourceSelections: (firstIndex === 0 ? resources : [...resources].reverse()).map((targetId) => ({
        requirementId: `${targetId}-required`,
        targetKind: "RESOURCE",
        targetId,
      })),
    },
  }));
  const control = contentionControls(context);
  await control.armCanonicalGuards(idempotencyKeys);
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const attempts = commands.map(async (command, index) => {
    await barrier;
    return executeContentionCommand(context.origins[index % context.origins.length]!, command);
  });
  release();
  const responses = await Promise.all(attempts);
  const winners = responses.flatMap((result, index) => (result.status === 201 ? [index] : []));
  assert.equal(winners.length, 1, `Exactly one of the overlapping academy series must commit: ${JSON.stringify(
    responses.map(({ status, body }) => ({ status, code: body.code ?? null })),
  )}`);
  const winner = winners[0]!;
  const loser = responses[1 - winner]!;
  assert.equal(loser.status, 409, `Losing series public error: ${String(loser.body.code ?? "no code")}`);
  assert(["INVENTORY_CAPACITY_CONFLICT", "OCCURRENCE_CAPACITY_CONFLICT"].includes(String(loser.body.code)));
  const winnerResult = responses[winner]!.body;
  const seriesId = winnerResult.bookingSeriesId;
  assert.equal(typeof seriesId, "string");
  assert.deepEqual(winnerResult.recurrenceIds, dates.slice(winner, winner + 3).map(academyRecurrenceId));
  const acquired = await control.guardAcquisitions(idempotencyKeys);
  const expected = [...resources].sort().flatMap((resourceId) => (
    dates.slice(winner, winner + 3).map((date) => `RESOURCE:${resourceId}:${date}`)
  ));
  assert.deepEqual([...new Set(acquired[winner])], expected, "The winning series used noncanonical inventory guards");

  const host = createAcademyProductionHost(context.env);
  try {
    const source = await host.initializeDataSource();
    const state = await inspectContentionDatabase(source, organizationId);
    assert.deepEqual(state.seriesIds, [seriesId]);
    assert.equal(state.bookings.length, 3);
    assert.equal(state.allocations.length, 6);
    assert.equal(state.idempotencyKeys.length, 1);
    assert.deepEqual(state.bookings.map((row) => row.occurrenceId).sort(), [
      winner, winner + 1, winner + 2,
    ].map(academyOccurrenceId).sort());
    assert(state.bookings.every((row) => row.seriesId === seriesId && row.partySize === 2 && row.status === "CONFIRMED"));
    for (const row of state.bookings) {
      assert.deepEqual(state.allocations.filter((allocation) => allocation.bookingId === row.bookingId)
        .map(({ targetId }) => targetId).sort(), [...resources].sort());
    }
    assert.deepEqual(state.auditTargets, [seriesId]);
    assert.deepEqual(state.outboxTargets, [seriesId]);
    assert(state.occurrences.every((occurrence) => occurrence.reserved === (
      state.bookings.some((booking) => booking.occurrenceId === occurrence.occurrenceId) ? 2 : 0
    )));
    context.record({
      publicState: {
        attempts: responses.map(({ status, body }) => ({
          status, code: body.code ?? null, bookingSeriesId: body.bookingSeriesId ?? null,
        })),
        applicationProcessIds: context.origins.map((_, index) => context.originProcessId(index)),
        recurrenceIds: winnerResult.recurrenceIds,
      },
      persistedState: { ...state, acquired },
      timeZone: "UTC",
    });
  } finally {
    if (host.dataSource.isInitialized) await host.dataSource.destroy();
  }
}
