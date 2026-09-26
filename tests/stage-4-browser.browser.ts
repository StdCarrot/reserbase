import {
  runAgentBrowserSmoke,
  withProductionHost,
} from "../packages/testing/dist/index.js";
import { fileURLToPath } from "node:url";

const packageDirectory = fileURLToPath(
  new URL("../apps/reference-next", import.meta.url),
);

await withProductionHost({
  packageDirectory,
  scenario: "stage-4-identity",
}, async (host) => {
  const interaction = await fetch(
    `${host.origin}/api/reserbase/auth/interactions/sign-in`,
  );
  if (
    interaction.status !== 200
    || interaction.headers.get("cache-control")?.includes("no-store") !== true
    || interaction.headers.get("x-frame-options") !== "DENY"
  ) {
    throw new Error(
      `Unexpected production sign-in response: ${interaction.status}`,
    );
  }

  const browser = await runAgentBrowserSmoke({
    origin: host.origin,
    expectedSnapshotText: "Sign in",
    interactionCommands: [
      ["open", `${host.origin}/reserbase/auth/sign-in`],
      ["wait", "500"],
    ],
    sessionPrefix: "reserbase-stage-4-identity",
  });
  console.log(JSON.stringify({
    scenario: "stage-4-identity",
    session: browser.session,
    origin: browser.origin,
    snapshot: browser.snapshot,
    console: browser.console,
    pageErrors: browser.pageErrors,
    close: browser.close.value,
  }));
});
