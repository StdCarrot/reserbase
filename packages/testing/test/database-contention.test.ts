import { describe, expect, test } from "vitest";

import { commonContentionIds } from "../src/release/contention.js";
import {
  requiredDatabaseRepresentativeRows,
  requiredFreshDatabaseRepresentativeRows,
} from "../src/release/database-contention.js";
import { RELEASE_DATABASE_TARGETS } from "../src/release/database-matrix.js";
import { RELEASE_IMPLEMENTATIONS, releaseScenarioKey } from "../src/release/scenario-manifest.js";

describe("database release contention coverage", () => {
  test.each(RELEASE_DATABASE_TARGETS)("covers the 66 common tuples and named cases on $key", (target) => {
    const rows = requiredDatabaseRepresentativeRows(target, ["contention"]);
    const commonKeys = rows
      .filter(({ id }) => id.startsWith("CC-"))
      .map(({ implementation, id }) => [implementation, id]);
    const expected = RELEASE_IMPLEMENTATIONS.flatMap((implementation) => (
      commonContentionIds(implementation).map((id) => [implementation, id])
    ));
    expect(commonKeys).toEqual(expected);
    expect(commonKeys).toHaveLength(66);
    expect(rows.some((row) => row.id === "AC-06")).toBe(true);
    expect(rows.some((row) => row.id === "CX-06")).toBe(true);
    expect(new Set(rows.map(releaseScenarioKey)).size).toBe(rows.length);
  });

  test("runs the full MySQL public behavioral surface on both namespace strategies", () => {
    const database = RELEASE_DATABASE_TARGETS.find(({ key }) => key === "mysql-database")!;
    const prefix = RELEASE_DATABASE_TARGETS.find(({ key }) => key === "mysql-prefix")!;
    const surfaces = ["headless", "browser", "protocol", "contention"] as const;
    const databaseRows = requiredDatabaseRepresentativeRows(database, surfaces);
    const prefixRows = requiredDatabaseRepresentativeRows(prefix, surfaces);
    expect(databaseRows.map(({ namespaceStrategy, ...row }) => row)).toEqual(prefixRows);
    expect(databaseRows.every(({ namespaceStrategy }) => namespaceStrategy === "database")).toBe(true);
    expect(databaseRows.filter(({ id }) => id === "CX-13")).toHaveLength(1);
    expect(databaseRows.filter(({ surface }) => surface === "browser")).toHaveLength(0);
  });

  test.each(RELEASE_DATABASE_TARGETS)("requires fresh controlled and namespace checks for $key", (target) => {
    const rows = requiredFreshDatabaseRepresentativeRows(target, ["headless", "protocol", "contention"]);
    expect(rows.map(({ implementation, surface, id }) => `${implementation}/${surface}/${id}`).sort()).toEqual([
      "auto-service/contention/CC-04",
      "auto-service/contention/CC-05",
      "auto-service/contention/CC-07",
      "auto-service/contention/CC-08",
      "auto-service/contention/CC-12",
      "auto-service/headless/CX-13",
      "museum/contention/MU-01",
      "museum/contention/MU-03",
      `museum/headless/${target.dialect === "postgres" ? "MU-05" : "MU-03"}`,
    ]);
    expect(rows.every(({ namespaceStrategy }) => namespaceStrategy === (
      target.namespaceStrategy === "database" ? "database" : undefined
    ))).toBe(true);
  });
});
