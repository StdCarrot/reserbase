import { describe, expect, test } from "vitest";

import {
  STAGE_3_BROWSER_SCENARIO_IDS,
  STAGE_3_DATABASE_TARGETS,
  STAGE_3_HEADLESS_SCENARIO_IDS,
  STAGE_3_PUBLIC_SURFACE_IDS,
  STAGE_3_PUBLIC_SURFACE_ROWS,
  assertStage3PublicSurfaceMatrix,
} from "../src/stage-3/public-surface-matrix.js";

describe("Stage 3 public surface matrix", () => {
  test("keeps one closed row for every Stage 3 exit surface", () => {
    expect(STAGE_3_PUBLIC_SURFACE_IDS).toEqual([
      "rest-api",
      "authorization",
      "openapi-sdk",
      "next-host",
      "administration",
      "extensions",
      "locales",
      "headless-scenarios",
      "browser-salon",
      "browser-museum",
      "browser-academy",
      "migration-12",
      "compatibility-hygiene",
    ]);
    expect(assertStage3PublicSurfaceMatrix(STAGE_3_PUBLIC_SURFACE_ROWS))
      .toBe(STAGE_3_PUBLIC_SURFACE_ROWS);
  });

  test("covers the delivered headless and browser scenario sets exactly", () => {
    expect(STAGE_3_HEADLESS_SCENARIO_IDS).toEqual([
      "MR-01", "MR-02", "MR-03", "MR-04", "MR-05",
      "VS-01", "VS-02", "VS-03", "VS-04", "VS-06",
      "SA-03",
      "CL-01", "CL-02", "CL-03", "CL-04", "CL-05", "CL-06",
      "MU-05",
      "AC-02", "AC-03",
    ]);
    expect(STAGE_3_BROWSER_SCENARIO_IDS).toEqual([
      "SA-01", "SA-02", "SA-03", "SA-04",
      "MU-01", "MU-02", "MU-03", "MU-04", "MU-06",
      "AC-01", "AC-02", "AC-03", "AC-05",
    ]);
  });

  test("requires migration 12 on every supported namespace target", () => {
    expect(STAGE_3_DATABASE_TARGETS).toEqual([
      "postgres-schema",
      "mysql-database",
      "mysql-prefix",
      "sqlite-prefix",
    ]);
  });
});
