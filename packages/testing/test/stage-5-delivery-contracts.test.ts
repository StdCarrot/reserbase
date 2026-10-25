import { describe, expect, test } from "vitest";

import {
  STAGE_5_DELIVERY_OPERATION_CONTRACTS,
  STAGE_5_DELIVERY_OPERATION_IDS,
  assertStage5AdministrationDeliveryContracts,
  assertStage5ServerDeliveryContracts,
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

  test("requires callers to provide complete independent observations", () => {
    expect(() => assertStage5ServerDeliveryContracts([])).toThrow(
      "Stage 5 server delivery operation registry is incomplete.",
    );
    expect(() => assertStage5AdministrationDeliveryContracts([])).toThrow(
      "Stage 5 administration delivery operation registry is incomplete.",
    );
  });
});
