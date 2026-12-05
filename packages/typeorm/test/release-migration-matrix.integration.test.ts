import { expect, test } from "vitest";

import { RELEASE_DATABASE_TARGETS } from "../../testing/src/release/database-matrix.js";
import { runMigrationMatrix } from "../../testing/src/release/migration-matrix.js";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
} from "../src/index.js";

test.each(RELEASE_DATABASE_TARGETS)("records the full $key migration lifecycle and recovery evidence", async (target) => {
  const evidence = await runMigrationMatrix(target, {
    createDatabaseNamespace,
    createReserbaseDataSourceConfiguration,
  });

  expect(evidence.engineVersion).toMatch(/\b\d+\.\d+(?:\.\d+)?\b/);
  expect(evidence.applied.map(({ timestamp }) => timestamp)).toEqual(
    Array.from({ length: 26 }, (_, index) => index + 1)
      .filter((timestamp) => target.dialect === "sqlite" || timestamp !== 2),
  );
  expect(evidence.repeatApplied).toEqual([]);
  expect(evidence.reversedLatest.map(({ timestamp }) => timestamp)).toEqual([26, 25, 24, 23]);
  expect(evidence.forwardOnly.timestamp).toBe(22);
  expect(evidence.reversedHistorical.map(({ timestamp }) => timestamp)).toEqual(
    Array.from({ length: 21 }, (_, index) => 21 - index)
      .filter((timestamp) => target.dialect === "sqlite" || timestamp !== 2),
  );
  expect(evidence.historicalBoundaries.map(({ through }) => through)).toEqual([
    null, ...evidence.reversedHistorical.map(({ timestamp }) => timestamp).reverse(),
  ]);
  expect(evidence.recovery.existingRequirement).toBe("PER_BOOKING");
  expect(evidence.recovery.retainedRequirement).toBe("PER_PARTICIPANT");
  expect(evidence.recovery.reapplied.map(({ timestamp }) => timestamp)).toEqual([22, 23, 24, 25, 26]);
  expect(evidence.ownedObjects).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "table", name: expect.stringMatching(/resource_requirement$/) }),
    expect.objectContaining({ kind: "table", name: expect.stringMatching(/offering_invitation$/) }),
    expect.objectContaining({ kind: "table", name: expect.stringMatching(/booking_delivery_effect$/) }),
    expect.objectContaining({ kind: "table", name: expect.stringMatching(/webhook_secret_retirement$/) }),
    expect.objectContaining({ kind: "index" }),
    expect.objectContaining({ kind: "constraint" }),
  ]));
  expect(evidence.hostSentinel).toEqual({ count: 1, value: "preserved" });
}, 60_000);
