import {
  runAgentBrowserSmoke,
  withProductionHost,
} from "@reserbase/testing";
import { fileURLToPath } from "node:url";

const packageDirectory = fileURLToPath(new URL("../..", import.meta.url));

await withProductionHost({
  packageDirectory,
  scenario: "academy",
  readinessPath: "/api/reserbase/health/live",
}, async (host) => {
  const health = await fetch(`${host.origin}/api/reserbase/health/live`).then(
    (response) => response.json(),
  );
  if (JSON.stringify(health) !== JSON.stringify({
    components: [{ name: "process", status: "available" }],
  })) {
    throw new Error(`Unexpected academy health response: ${JSON.stringify(health)}`);
  }
  const browser = await runAgentBrowserSmoke({
    origin: host.origin,
    expectedSnapshotText: "Academy enrollment",
    interactionCommands: [
      ["set", "headers", JSON.stringify({ "Accept-Language": "en" })],
      ["reload"],
    ],
    sessionPrefix: "reserbase-academy",
  });
  console.log(JSON.stringify({
    scenario: "academy",
    session: browser.session,
    origin: browser.origin,
    snapshot: browser.snapshot,
    console: browser.console,
    pageErrors: browser.pageErrors,
    close: browser.close.value,
  }));
});
