import { describe, expect, test } from "vitest";

import { minimumStage5Command } from "../scripts/verify-stage-5.mjs";

describe("Stage 5 minimum-runtime verification", () => {
  test("forwards the clean source baseline to inherited Stage 4 self-tests", () => {
    const command = minimumStage5Command(
      "/temporary/source",
      "stage-5-minimum-test",
      {
        RESERBASE_MYSQL_PORT: "33061",
        RESERBASE_POSTGRES_PORT: "54321",
      },
    );

    expect(command.arguments).toEqual(expect.arrayContaining([
      "/temporary/source:/source:ro",
      "RESERBASE_STAGE4_2_SOURCE_ROOT=/source",
      "node:22.24.0-bookworm",
    ]));
    expect(command.arguments.at(-1)).toContain(
      "pnpm verify:stage-5 --minimum-source",
    );
  });
});
