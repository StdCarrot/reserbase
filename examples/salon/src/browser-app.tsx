"use client";

import { ReserbaseApiError, createReserbaseClient } from "@reserbase/sdk";
import { useState } from "react";

const organizationId = "organization-a";
const fixedTime = Object.freeze({
  kind: "FIXED_OCCURRENCE" as const,
  occurrenceId: "salon-browser-occurrence",
});

function client(role: "customer" | "employee" | "manager" = "customer") {
  return createReserbaseClient({
    baseUrl: `${window.location.origin}/api/reserbase/v1`,
    headers: { "x-example-role": role },
  });
}

function bookingBody(
  serviceOfferingId: string,
  resourceSelections: readonly Readonly<{
    requirementId: string;
    targetKind: "RESOURCE";
    targetId: string;
  }>[] = [],
) {
  return {
    serviceOfferingId,
    requestedTime: fixedTime,
    partySize: 1,
    participantIds: [],
    resourceSelections,
  };
}

export function SalonBrowserApp() {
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
      <h1>Salon reservation host</h1>
      <p>Stylist selection and assignment scenario.</p>

      <section aria-labelledby="customer-flows">
        <h2 id="customer-flows">Customer reservations</h2>
        <h3>SA-01 selected stylist</h3>
        {button("sa-01", "Book stylist-eligible", async () => {
          await client().bookingCreate({
            organizationId,
            idempotencyKey: "sa-01",
            body: bookingBody("salon-selected", [{
              requirementId: "selected-stylist",
              targetKind: "RESOURCE",
              targetId: "stylist-eligible",
            }]),
          });
          return "SA-01 confirmed with stylist-eligible";
        })}

        <h3>SA-02 automatic assignment</h3>
        {button("sa-02", "Book any eligible stylist", async () => {
          await client().bookingCreate({
            organizationId,
            idempotencyKey: "sa-02",
            body: bookingBody("salon-automatic"),
          });
          return "SA-02 confirmed with an eligible stylist";
        })}

        <h3>SA-03 approval assignment</h3>
        {button("sa-03-submit", "Submit approval request", async () => {
          await client().bookingCreate({
            organizationId,
            idempotencyKey: "sa-03",
            body: bookingBody("salon-deferred"),
          });
          return "SA-03 pending in the stylist pool";
        })}
      </section>

      <section aria-labelledby="staff-flows">
        <h2 id="staff-flows">Administration</h2>
        {button("sa-03-approve", "Manager approves SA-03", async () => {
          await client("manager").bookingApprove({
            organizationId,
            idempotencyKey: "sa-03-approve",
            path: { bookingId: "sa-03" },
            body: {
              requirementId: "approval",
              resourceSelections: [{
                requirementId: "deferred-stylist",
                targetKind: "RESOURCE",
                targetId: "stylist-eligible",
              }],
            },
          });
          return "SA-03 manager confirmed stylist-eligible";
        })}

        <h3>SA-04 manual assignment</h3>
        {button("sa-04-submit", "Submit manual assignment request", async () => {
          await client().bookingCreate({
            organizationId,
            idempotencyKey: "sa-04",
            body: bookingBody("salon-manual"),
          });
          return "SA-04 pending without an assignment";
        })}
        {button("sa-04-employee", "Employee attempts assignment", async () => {
          await client("employee").bookingAssign({
            organizationId,
            idempotencyKey: "sa-04-employee",
            path: { bookingId: "sa-04" },
            body: {
              requirementId: "manual-stylist",
              resourceSelections: [{
                requirementId: "manual-stylist",
                targetKind: "RESOURCE",
                targetId: "stylist-eligible",
              }],
            },
          });
          return "SA-04 employee assignment unexpectedly succeeded";
        })}
        {button("sa-04-manager", "Manager assigns stylist", async () => {
          await client("manager").bookingAssign({
            organizationId,
            idempotencyKey: "sa-04-manager",
            path: { bookingId: "sa-04" },
            body: {
              requirementId: "manual-stylist",
              resourceSelections: [{
                requirementId: "manual-stylist",
                targetKind: "RESOURCE",
                targetId: "stylist-eligible",
              }],
            },
          });
          return "SA-04 manager confirmed stylist-eligible";
        })}
      </section>
    </main>
  );
}
