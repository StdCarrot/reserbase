import {
  runAgentBrowserSmoke,
  withProductionHost,
} from "@reserbase/testing";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const packageDirectory = fileURLToPath(new URL("../..", import.meta.url));

await withProductionHost({
  packageDirectory,
  scenario: "museum",
  readinessPath: "/api/reserbase/liveness",
  environment: {
    ...process.env,
    NODE_ENV: "production",
    RESERBASE_CREDENTIAL_PROTECTION_KEY: randomBytes(32).toString("base64url"),
  },
}, async (host) => {
  const health = await fetch(`${host.origin}/api/reserbase/liveness`).then(
    (response) => response.json(),
  );
  if (JSON.stringify(health) !== JSON.stringify({
    components: [{ name: "process", status: "available" }],
  })) {
    throw new Error(`Unexpected museum health response: ${JSON.stringify(health)}`);
  }
  const browser = await runAgentBrowserSmoke({
    origin: host.origin,
    expectedSnapshotText: "Museum admission host",
    sessionPrefix: "reserbase-museum",
  });
  console.log(JSON.stringify({
    scenario: "museum",
    session: browser.session,
    origin: browser.origin,
    snapshot: browser.snapshot,
    console: browser.console,
    pageErrors: browser.pageErrors,
    close: browser.close.value,
  }));
});
