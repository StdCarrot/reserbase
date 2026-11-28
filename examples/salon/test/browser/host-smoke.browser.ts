import { randomBytes } from "node:crypto";

import {
  runAgentBrowserSmoke,
  withProductionHost,
} from "@reserbase/testing";
import { fileURLToPath } from "node:url";

const probeToken = randomBytes(32).toString("base64url");
const packageDirectory = fileURLToPath(new URL("../..", import.meta.url));

await withProductionHost({
  packageDirectory,
  scenario: "salon",
  environment: { ...process.env, RESERBASE_OPERATIONAL_PROBE_TOKEN: probeToken },
}, async (host) => {
  const health = await fetch(`${host.origin}/api/reserbase/health`, {
    headers: { authorization: `Bearer ${probeToken}` },
  }).then(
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
