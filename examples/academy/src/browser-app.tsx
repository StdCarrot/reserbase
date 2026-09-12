"use client";

import { ReserbaseApiError, createReserbaseClient } from "@reserbase/sdk";
import { useState } from "react";

const organizationId = "organization-a";

function client(role: "customer" | "manager" = "customer") {
  return createReserbaseClient({
    baseUrl: `${window.location.origin}/api/reserbase/v1`,
    headers: { "x-example-role": role },
  });
}

function enrollmentBody(serviceOfferingId: string, occurrenceId: string) {
  return {
    serviceOfferingId,
    requestedTime: { kind: "FIXED_OCCURRENCE" as const, occurrenceId },
    partySize: 1,
    participantIds: ["customer"],
    resourceSelections: [],
  };
}

function seriesBody() {
  return {
    serviceOfferingId: "math-offering",
    firstLocalDate: "2030-01-01",
    localStartTime: "10:00",
    durationMinutes: 60,
    timeZone: "UTC",
    recurrence: {
      frequency: "WEEKLY" as const,
      intervalWeeks: 1,
      byWeekday: [2],
      boundary: { kind: "COUNT" as const, count: 3 },
    },
    exclusionRecurrenceIds: [],
    occurrenceIds: [
      "math-occurrence-1",
      "math-occurrence-2",
      "math-occurrence-3",
    ],
    partySize: 1,
    participantIds: ["customer"],
    resourceSelections: [],
  };
}

export function AcademyBrowserApp() {
  const [results, setResults] = useState<Readonly<Record<string, string>>>({});
  const [busy, setBusy] = useState<string | null>(null);

  async function run(id: string, action: () => Promise<string>) {
    setBusy(id);
    try {
      const value = await action();
      setResults((current) => ({ ...current, [id]: value }));
    } catch (error) {
      const message = error instanceof ReserbaseApiError
        ? `${id} ${error.code}`
        : `${id} UNEXPECTED_ERROR`;
      setResults((current) => ({ ...current, [id]: message }));
    } finally {
      setBusy(null);
    }
  }

  const button = (id: string, label: string, action: () => Promise<string>) => (
    <div>
      <button
        data-action={id}
        disabled={busy !== null}
        onClick={() => void run(id, action)}
        type="button"
      >
        {label}
      </button>
      {results[id] === undefined ? null : <p data-result={id}>{results[id]}</p>}
    </div>
  );

  return (
    <main style={{ fontFamily: "system-ui", margin: "2rem auto", maxWidth: 780 }}>
      <h1>Academy enrollment host</h1>
      <p>Recurring class and enrollment scenario.</p>

      <section aria-labelledby="enrollment">
        <h2 id="enrollment">Class enrollment</h2>
        <h3>AC-01 subject enrollment</h3>
        {button("ac-01-valid", "Enroll in math occurrence 1", async () => {
          await client().bookingCreate({
            organizationId,
            idempotencyKey: "ac-01-valid",
            body: enrollmentBody("math-offering", "math-occurrence-1"),
          });
          return "AC-01 math enrollment confirmed";
        })}
        {button("ac-01-subject", "Try science against a math class", async () => {
          await client().bookingCreate({
            organizationId,
            idempotencyKey: "ac-01-subject",
            body: enrollmentBody("science-offering", "math-occurrence-2"),
          });
          return "AC-01 mismatched subject unexpectedly confirmed";
        })}
        {button("ac-01-tenant", "Try another organization class", async () => {
          await client().bookingCreate({
            organizationId,
            idempotencyKey: "ac-01-tenant",
            body: enrollmentBody("other-offering", "other-occurrence"),
          });
          return "AC-01 cross-organization enrollment unexpectedly confirmed";
        })}
      </section>

      <section aria-labelledby="weekly-series">
        <h2 id="weekly-series">Weekly enrollment</h2>
        <h3>AC-02 finite weekly series</h3>
        {button("ac-02-create", "Create a three-class series", async () => {
          await client().bookingSeriesCreate({
            organizationId,
            idempotencyKey: "ac-02-weekly",
            body: seriesBody(),
          });
          return "AC-02 all three recurring classes committed";
        })}
        {button("ac-02-conflict", "Try a conflicting series", async () => {
          await client().bookingSeriesCreate({
            organizationId,
            idempotencyKey: "ac-02-conflict",
            body: seriesBody(),
          });
          return "AC-02 conflicting series unexpectedly committed";
        })}
      </section>

      <section aria-labelledby="administration">
        <h2 id="administration">Administration</h2>
        <h3>AC-03 schedule exceptions</h3>
        {button("ac-03", "Close and move future classes", async () => {
          await client("manager").scheduleReplace({
            organizationId,
            idempotencyKey: "ac-03-schedule",
            path: { ownerKind: "offerings", ownerId: "math-offering" },
            body: { schedule: { timeZone: "UTC" } },
          });
          return "AC-03 exceptions changed availability without rewriting bookings";
        })}
      </section>

      <section aria-labelledby="series-edits">
        <h2 id="series-edits">Series changes</h2>
        <h3>AC-05 occurrence, forward, and whole edits</h3>
        {button("ac-05-occurrence", "Edit one occurrence", async () => {
          await client().bookingSeriesEditOccurrence({
            organizationId,
            idempotencyKey: "ac-05-occurrence",
            path: { bookingSeriesId: "ac-05-series" },
            body: {
              selectedRecurrenceId: "20300108T100000[UTC]",
              replacement: {
                kind: "FIXED_OCCURRENCE",
                occurrenceId: "math-occurrence-4",
              },
              resourceSelections: [],
            },
          });
          return "AC-05 occurrence override persisted";
        })}
        {button("ac-05-forward", "Split this and following classes", async () => {
          await client().bookingSeriesSplitForward({
            organizationId,
            idempotencyKey: "ac-05-forward",
            path: { bookingSeriesId: "ac-05-series" },
            body: { selectedRecurrenceId: "20300108T100000[UTC]" },
          });
          return "AC-05 forward split retained stable recurrence identifiers";
        })}
        {button("ac-05-whole", "Edit the whole remaining series", async () => {
          await client().bookingSeriesEditWhole({
            organizationId,
            idempotencyKey: "ac-05-whole",
            path: { bookingSeriesId: "ac-05-series" },
            body: { durationMinutes: 45, resourceSelections: [] },
          });
          return "AC-05 whole-series duration changed to 45 minutes";
        })}
      </section>
    </main>
  );
}
