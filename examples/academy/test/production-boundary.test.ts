import { expect, test } from "vitest";

import { academyComposition } from "../src/reserbase.js";

test("fixture role headers do not grant access to Academy booking", async () => {
  await academyComposition.migrateDataSource();
  try {
    const response = await academyComposition.server.handle(new Request(
      "http://localhost:3000/api/reserbase/v1/bookings",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "fixture-role-attempt",
          "x-example-role": "manager",
          "x-organization-id": "organization-a",
        },
        body: JSON.stringify({
          serviceOfferingId: "math-offering",
          requestedTime: { kind: "FIXED_OCCURRENCE", occurrenceId: "math-occurrence-1" },
          partySize: 1,
          participantIds: ["customer"],
          resourceSelections: [],
        }),
      },
    ));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "ORGANIZATION_CONTEXT_REQUIRED" });
    expect(await academyComposition.dataSource.getRepository("ReserbaseBooking").count()).toBe(0);
  } finally {
    await academyComposition.dataSource.destroy();
  }
});
