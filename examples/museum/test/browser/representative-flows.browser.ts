import {
  runAgentBrowserSmoke,
  withProductionHost,
} from "@reserbase/testing";
import { fileURLToPath } from "node:url";

const packageDirectory = fileURLToPath(new URL("../..", import.meta.url));

await withProductionHost({
  packageDirectory,
  scenario: "museum",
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
        ["wait", "1500"],
      ],
      sessionPrefix: `reserbase-museum-${action}`,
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

  function equal(actual: unknown, expected: unknown, label: string) {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(`Unexpected ${label}: ${JSON.stringify(actual)}`);
    }
  }

  await browserAction("mu-01", "MU-01 one party committed within finite capacity");
  const mu01 = await state("/occurrences/mu-01-fixed-finite");
  if (
    mu01.capacity !== 4
    || mu01.capacityState !== "FINITE"
    || (mu01.reservedQuantity !== 2 && mu01.reservedQuantity !== 3)
  ) {
    throw new Error(`Unexpected MU-01 public occurrence state: ${JSON.stringify(mu01)}`);
  }

  await browserAction("mu-02", "MU-02 unlimited admission kept no finite counter");
  equal(await state("/occurrences/mu-02-fixed-unlimited"), {
    capacity: null,
    capacityState: "UNLIMITED",
    reservedQuantity: null,
  }, "MU-02 public occurrence state");

  await browserAction("mu-03-first", "MU-03 first overlapping party confirmed");
  equal(await state("/bookings/mu-03-first"), {
    partySize: 2,
    status: "CONFIRMED",
  }, "MU-03 first booking");
  await browserAction("mu-03-overflow", "mu-03-overflow INVENTORY_CAPACITY_CONFLICT");
  equal(await state("/bookings/mu-03-first"), {
    partySize: 2,
    status: "CONFIRMED",
  }, "MU-03 preserved booking");
  await browserAction("mu-03-later", "MU-03 later party reused finite capacity");
  equal(await state("/bookings/mu-03-later"), {
    partySize: 3,
    status: "CONFIRMED",
  }, "MU-03 later booking");

  await browserAction("mu-04-valid", "MU-04 capacity stayed unlimited");
  equal(await state("/bookings/mu-04-first"), {
    partySize: 50,
    status: "CONFIRMED",
  }, "MU-04 valid booking");
  await browserAction("mu-04-invalid", "mu-04-invalid SCHEDULE_NOT_AVAILABLE");
  equal(await state("/bookings/mu-04-first"), {
    partySize: 50,
    status: "CONFIRMED",
  }, "MU-04 preserved booking");

  await browserAction("mu-06-book", "MU-06 original party size is 2");
  equal(await state("/bookings/mu-06-book"), {
    partySize: 2,
    status: "CONFIRMED",
  }, "MU-06 original booking");
  await browserAction("mu-06-grow", "mu-06-grow INVENTORY_CAPACITY_CONFLICT");
  equal(await state("/bookings/mu-06-book"), {
    partySize: 2,
    status: "CONFIRMED",
  }, "MU-06 preserved booking");
  equal(await state("/occurrences/mu-06-fixed-finite"), {
    capacity: 4,
    capacityState: "FINITE",
    reservedQuantity: 4,
  }, "MU-06 public occurrence state");

  console.log(JSON.stringify({ scenario: "museum", result: "passed" }));
});
