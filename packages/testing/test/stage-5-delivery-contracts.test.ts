import { describe, expect, test } from "vitest";

import {
  STAGE_5_DELIVERY_OPERATION_CONTRACTS,
  STAGE_5_DELIVERY_OPERATION_IDS,
  assertStage5DeliveryContracts,
} from "../src/index.js";

describe("Stage 5 delivery contracts", () => {
  test("defines the exact versioned delivery operation registry", () => {
    expect(STAGE_5_DELIVERY_OPERATION_IDS).toHaveLength(26);
    expect(new Set(STAGE_5_DELIVERY_OPERATION_IDS).size).toBe(26);
    expect(STAGE_5_DELIVERY_OPERATION_IDS).toEqual(
      STAGE_5_DELIVERY_OPERATION_CONTRACTS.map(({ operationId }) => operationId),
    );
    expect(STAGE_5_DELIVERY_OPERATION_CONTRACTS.every(Object.isFrozen)).toBe(true);
  });

  test("rejects a missing route or a reordered registry", () => {
    const observations = STAGE_5_DELIVERY_OPERATION_CONTRACTS.map((entry) => ({
      ...entry,
      serviceEntry: true,
      routeEntry: true,
    }));
    expect(assertStage5DeliveryContracts(observations)).toBe(true);
    expect(() => assertStage5DeliveryContracts([
      ...observations.slice(1),
      observations[0]!,
    ])).toThrow("Stage 5 delivery operation registry is incomplete.");
    expect(() => assertStage5DeliveryContracts(observations.map((entry, index) => ({
      ...entry,
      routeEntry: index === 0 ? false : entry.routeEntry,
    })))).toThrow("Stage 5 delivery operation waitlist.join is incomplete.");
  });
});
