import {
  runAgentBrowserSmoke,
  withProductionHost,
} from "@reserbase/testing";
import { fileURLToPath } from "node:url";

const packageDirectory = fileURLToPath(new URL("../..", import.meta.url));

await withProductionHost({
  packageDirectory,
  scenario: "salon",
}, async (host) => {
  async function browserAction(
    action: string,
    result: string,
  ) {
    await runAgentBrowserSmoke({
      origin: host.origin,
      expectedSnapshotText: result,
      interactionCommands: [
        ["wait", "1000"],
        [
          "eval",
          `document.querySelector('[data-action="${action}"]')?.click()`,
        ],
        ["wait", "1500"],
      ],
      sessionPrefix: `reserbase-salon-${action}`,
    });
  }

  async function bookingState(
    bookingId: string,
    expected: Readonly<{ allocationTargets: readonly string[]; status: string }>,
  ) {
    const response = await fetch(
      `${host.origin}/api/reserbase/v1/bookings/${bookingId}`,
      { headers: { accept: "application/json", "x-organization-id": "organization-a" } },
    );
    const body = await response.json();
    if (!response.ok || JSON.stringify(body) !== JSON.stringify(expected)) {
      throw new Error(
        `Unexpected ${bookingId} public state (${response.status}): ${JSON.stringify(body)}`,
      );
    }
  }

  await browserAction("sa-01", "SA-01 confirmed with stylist-eligible");
  await bookingState("sa-01", {
    allocationTargets: ["stylist-eligible"],
    status: "CONFIRMED",
  });

  await browserAction("sa-02", "SA-02 confirmed with an eligible stylist");
  await bookingState("sa-02", {
    allocationTargets: ["stylist-eligible"],
    status: "CONFIRMED",
  });

  await browserAction("sa-03-submit", "SA-03 pending in the stylist pool");
  await bookingState("sa-03", {
    allocationTargets: ["stylist-pool"],
    status: "PENDING",
  });
  await browserAction("sa-03-approve", "SA-03 manager confirmed stylist-eligible");
  await bookingState("sa-03", {
    allocationTargets: ["stylist-eligible"],
    status: "CONFIRMED",
  });

  await browserAction("sa-04-submit", "SA-04 pending without an assignment");
  await bookingState("sa-04", { allocationTargets: [], status: "PENDING" });
  await browserAction("sa-04-employee", "sa-04-employee AUTHORIZATION_DENIED");
  await bookingState("sa-04", { allocationTargets: [], status: "PENDING" });
  await browserAction("sa-04-manager", "SA-04 manager confirmed stylist-eligible");
  await bookingState("sa-04", {
    allocationTargets: ["stylist-eligible"],
    status: "CONFIRMED",
  });

  console.log(JSON.stringify({ scenario: "salon", result: "passed" }));
});
