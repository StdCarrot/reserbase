"use client";

import { ReserbaseApiError, createReserbaseClient } from "@reserbase/sdk";
import { useState } from "react";

const organizationId = "organization-a";

function client() {
  return createReserbaseClient({
    baseUrl: `${window.location.origin}/api/reserbase/v1`,
  });
}

function fixedBody(serviceOfferingId: string, partySize: number) {
  return {
    serviceOfferingId,
    requestedTime: {
      kind: "FIXED_OCCURRENCE" as const,
      occurrenceId: serviceOfferingId.startsWith("fixed-finite")
        ? "fixed-finite"
        : "fixed-unlimited",
    },
    partySize,
    participantIds: [],
    resourceSelections: [],
  };
}

function flexibleBody(serviceOfferingId: string, partySize: number, hour: number) {
  const start = String(hour).padStart(2, "0");
  const end = String(hour + 1).padStart(2, "0");
  return {
    serviceOfferingId,
    requestedTime: {
      kind: "ON_DEMAND" as const,
      startInstant: `2030-01-01T${start}:00:00.000Z`,
      endInstant: `2030-01-01T${end}:00:00.000Z`,
      timeZone: "UTC",
    },
    partySize,
    participantIds: [],
    resourceSelections: [],
  };
}

export function MuseumBrowserApp() {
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
    <main style={{ fontFamily: "system-ui", margin: "2rem auto", maxWidth: 760 }}>
      <h1>Museum admission host</h1>
      <p>Fixed and flexible admission capacity scenario.</p>

      <section aria-labelledby="fixed-admission">
        <h2 id="fixed-admission">Scheduled admission</h2>
        <h3>MU-01 fixed finite admission</h3>
        {button("mu-01", "Run finite-capacity contenders", async () => {
          await client().bookingCreate({
            organizationId,
            idempotencyKey: "mu-01-competition",
            body: fixedBody("fixed-finite-offering", 1),
          });
          return "MU-01 one party committed within finite capacity";
        })}

        <h3>MU-02 fixed unlimited admission</h3>
        {button("mu-02", "Book two unlimited parties", async () => {
          const api = client();
          await api.bookingCreate({
            organizationId,
            idempotencyKey: "mu-02-first",
            body: fixedBody("fixed-unlimited-offering", 20),
          });
          await api.bookingCreate({
            organizationId,
            idempotencyKey: "mu-02-second",
            body: fixedBody("fixed-unlimited-offering", 40),
          });
          return "MU-02 unlimited admission kept no finite counter";
        })}
      </section>

      <section aria-labelledby="flexible-admission">
        <h2 id="flexible-admission">Flexible admission</h2>
        <h3>MU-03 finite flexible admission</h3>
        {button("mu-03-first", "Book party at 10:00", async () => {
          await client().bookingCreate({
            organizationId,
            idempotencyKey: "mu-03-first",
            body: flexibleBody("flexible-finite-offering", 2, 10),
          });
          return "MU-03 first overlapping party confirmed";
        })}
        {button("mu-03-overflow", "Try overlapping overflow", async () => {
          await client().bookingCreate({
            organizationId,
            idempotencyKey: "mu-03-overflow",
            body: flexibleBody("flexible-finite-offering", 2, 10),
          });
          return "MU-03 overflow unexpectedly confirmed";
        })}
        {button("mu-03-later", "Book non-overlapping party", async () => {
          await client().bookingCreate({
            organizationId,
            idempotencyKey: "mu-03-later",
            body: flexibleBody("flexible-finite-offering", 3, 11),
          });
          return "MU-03 later party reused finite capacity";
        })}

        <h3>MU-04 unlimited flexible admission</h3>
        {button("mu-04-valid", "Book unlimited window", async () => {
          const api = client();
          await api.bookingCreate({
            organizationId,
            idempotencyKey: "mu-04-first",
            body: flexibleBody("flexible-unlimited-offering", 50, 10),
          });
          await api.bookingCreate({
            organizationId,
            idempotencyKey: "mu-04-second",
            body: flexibleBody("flexible-unlimited-offering", 75, 10),
          });
          return "MU-04 capacity stayed unlimited";
        })}
        {button("mu-04-invalid", "Try time outside the schedule", async () => {
          await client().bookingCreate({
            organizationId,
            idempotencyKey: "mu-04-invalid",
            body: flexibleBody("flexible-unlimited-offering", 1, 8),
          });
          return "MU-04 invalid schedule unexpectedly confirmed";
        })}
      </section>

      <section aria-labelledby="party-size">
        <h2 id="party-size">Reservation changes</h2>
        <h3>MU-06 atomic party-size change</h3>
        {button("mu-06-book", "Fill the finite occurrence", async () => {
          const api = client();
          await api.bookingCreate({
            organizationId,
            idempotencyKey: "mu-06-book",
            body: fixedBody("fixed-finite-offering", 2),
          });
          await api.bookingCreate({
            organizationId,
            idempotencyKey: "mu-06-competitor",
            body: fixedBody("fixed-finite-offering", 2),
          });
          return "MU-06 original party size is 2";
        })}
        {button("mu-06-grow", "Try increasing the party", async () => {
          await client().bookingChangePartySize({
            organizationId,
            idempotencyKey: "mu-06-grow",
            path: { bookingId: "mu-06-book" },
            body: { partySize: 3, resourceSelections: [] },
          });
          return "MU-06 party-size increase unexpectedly committed";
        })}
      </section>
    </main>
  );
}
