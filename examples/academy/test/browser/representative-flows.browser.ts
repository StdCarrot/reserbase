import {
  runAgentBrowserSmoke,
  withProductionHost,
} from "@reserbase/testing";
import { fileURLToPath } from "node:url";

const packageDirectory = fileURLToPath(new URL("../..", import.meta.url));

await withProductionHost({
  packageDirectory,
  scenario: "academy",
}, async (host) => {
  async function browserAction(action: string, expected: string) {
    await runAgentBrowserSmoke({
      origin: host.origin,
      expectedSnapshotText: expected,
      interactionCommands: [
        ["wait", "1000"],
        [
          "eval",
          `document.querySelector('[data-action="${action}"]')?.click()`,
        ],
        ["wait", "1800"],
      ],
      sessionPrefix: `reserbase-academy-${action}`,
    });
  }

  async function state(path: string) {
    const response = await fetch(`${host.origin}/api/reserbase/v1${path}`, {
      headers: { accept: "application/json", "x-organization-id": "organization-a" },
    });
    const body = await response.json();
    if (!response.ok) {
      throw new Error(`Public state ${path} failed (${response.status}): ${JSON.stringify(body)}`);
    }
    return body as Readonly<Record<string, unknown>>;
  }

  await browserAction("ac-01-valid", "AC-01 math enrollment confirmed");
  const enrollment = await state("/bookings/ac-01-valid");
  if (
    enrollment.occurrenceId !== "math-occurrence-1"
    || enrollment.serviceOfferingId !== "math-offering"
    || enrollment.status !== "CONFIRMED"
  ) {
    throw new Error(`Unexpected AC-01 public state: ${JSON.stringify(enrollment)}`);
  }
  await browserAction("ac-01-subject", "ac-01-subject TENANT_RECORD_NOT_FOUND");
  await state("/bookings/ac-01-valid");
  await browserAction("ac-01-tenant", "ac-01-tenant TENANT_RECORD_NOT_FOUND");
  await state("/bookings/ac-01-valid");

  await browserAction("ac-02-create", "AC-02 all three recurring classes committed");
  const weekly = await state("/booking-series/ac-02-weekly");
  if (
    weekly.bookingCount !== 3
    || weekly.allocationCount !== 6
    || !Array.isArray(weekly.recurrenceIds)
    || !Array.isArray(weekly.persistedRecurrenceIds)
    || JSON.stringify(weekly.recurrenceIds) !== JSON.stringify(weekly.persistedRecurrenceIds)
  ) {
    throw new Error(`Unexpected AC-02 public state: ${JSON.stringify(weekly)}`);
  }
  await browserAction("ac-02-conflict", "ac-02-conflict INVENTORY_CAPACITY_CONFLICT");
  const conflict = await state("/booking-series/ac-02-conflict");
  if (
    conflict.allocations !== 0
    || conflict.bookings !== 0
    || conflict.series !== 0
  ) {
    throw new Error(`Unexpected AC-02 conflict state: ${JSON.stringify(conflict)}`);
  }

  await browserAction(
    "ac-03",
    "AC-03 exceptions changed availability without rewriting bookings",
  );
  const schedule = await state("/schedules/offerings/math-offering");
  if (
    !Array.isArray(schedule.closedStarts)
    || schedule.closedStarts.length !== 0
    || !Array.isArray(schedule.movedStarts)
    || schedule.movedStarts.length !== 1
    || schedule.existingBookingStart !== schedule.existingOccurrenceStart
  ) {
    throw new Error(`Unexpected AC-03 public state: ${JSON.stringify(schedule)}`);
  }

  await browserAction("ac-05-occurrence", "AC-05 occurrence override persisted");
  const occurrence = await state("/booking-series/ac-05-occurrence");
  if (
    occurrence.overrideKind !== "REPLACEMENT"
    || occurrence.occurrenceId !== "math-occurrence-4"
  ) {
    throw new Error(`Unexpected AC-05 occurrence state: ${JSON.stringify(occurrence)}`);
  }
  await browserAction(
    "ac-05-forward",
    "AC-05 forward split retained stable recurrence identifiers",
  );
  const forward = await state("/booking-series/ac-05-forward");
  if (forward.stableRecurrenceIds !== true || !Array.isArray(forward.members)) {
    throw new Error(`Unexpected AC-05 forward state: ${JSON.stringify(forward)}`);
  }
  await browserAction(
    "ac-05-whole",
    "AC-05 whole-series duration changed to 45 minutes",
  );
  const whole = await state("/booking-series/ac-05-whole");
  if (
    whole.durationMinutes !== 45
    || !Array.isArray(whole.replacements)
    || whole.replacements.length !== 2
  ) {
    throw new Error(`Unexpected AC-05 whole state: ${JSON.stringify(whole)}`);
  }

  console.log(JSON.stringify({ scenario: "academy", result: "passed" }));
});
