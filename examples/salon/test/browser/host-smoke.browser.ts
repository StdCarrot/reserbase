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
  const health = await fetch(`${host.origin}/api/reserbase/health`).then(
    (response) => response.json(),
  );
  if (JSON.stringify(health) !== JSON.stringify({
    components: [{ name: "reference-database", status: "available" }],
  })) {
    throw new Error(`Unexpected salon health response: ${JSON.stringify(health)}`);
  }
  const browser = await runAgentBrowserSmoke({
    origin: host.origin,
    expectedSnapshotText: "Salon reservation host",
    sessionPrefix: "reserbase-salon",
  });
  console.log(JSON.stringify({
    scenario: "salon",
    session: browser.session,
    origin: browser.origin,
    snapshot: browser.snapshot,
    console: browser.console,
    pageErrors: browser.pageErrors,
    close: browser.close.value,
  }));
});
