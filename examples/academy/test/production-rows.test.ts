import { fileURLToPath } from "node:url";

import { runReleaseScenario } from "@reserbase/testing";
import { expect, test } from "vitest";

import { prepareReleaseHost, releaseScenarios } from "./release-scenarios.js";

const packageDirectory = fileURLToPath(new URL("..", import.meta.url));
const surface = process.env.RESERBASE_ACADEMY_BROWSER === "1" ? "browser"
  : process.env.RESERBASE_ACADEMY_PROTOCOL === "1" ? "protocol"
  : process.env.RESERBASE_ACADEMY_CONTENTION === "1" ? "contention" : "headless";

for (const scenario of releaseScenarios.filter((entry) => entry.surface === surface)) {
  test(`Academy ${scenario.surface} ${scenario.id}`, async () => {
    const result = await runReleaseScenario({
      row: { id: scenario.id, implementation: "academy", target: "sqlite", surface },
      scenario,
      module: { releaseScenarios, prepareReleaseHost },
      packageDirectory,
      interruptionModule: fileURLToPath(new URL("../../shared/test/interruption-checkpoint.mjs", import.meta.url)),
    });
    expect(result.key).toContain(scenario.id);
  }, 120_000);
}
