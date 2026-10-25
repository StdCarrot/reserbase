import { describe, expect, test } from "vitest";

import {
  DELIVERY_ADMIN_OPERATION_OWNERSHIP,
} from "../packages/admin/src/index.js";
import {
  assertStage5AdministrationDeliveryContracts,
} from "../packages/testing/src/index.js";

describe("Stage 5 administration delivery contract observations", () => {
  test("matches production page ownership and renderable control metadata", () => {
    expect(assertStage5AdministrationDeliveryContracts(
      DELIVERY_ADMIN_OPERATION_OWNERSHIP,
    )).toBe(true);
  });

  test("rejects missing, duplicated, misowned, and unrendered operations", () => {
    const actual = DELIVERY_ADMIN_OPERATION_OWNERSHIP;
    expect(() => assertStage5AdministrationDeliveryContracts(
      actual.slice(1),
    )).toThrow(
      "Stage 5 administration delivery operation registry is incomplete.",
    );
    expect(() => assertStage5AdministrationDeliveryContracts([
      actual[0]!,
      ...actual.slice(0, -1),
    ])).toThrow(
      "Stage 5 administration delivery operation registry is incomplete.",
    );
    expect(() => assertStage5AdministrationDeliveryContracts(actual.map(
      (entry) => entry.operationId === "paymentIntent.reconcile"
        ? { ...entry, administrationPageId: "refunds" }
        : entry,
    ))).toThrow(
      "Stage 5 administration delivery operation paymentIntent.reconcile is incomplete.",
    );
    expect(() => assertStage5AdministrationDeliveryContracts(actual.map(
      (entry) => entry.operationId === "webhookSubscription.test"
        ? { ...entry, controlPageIds: [] }
        : entry,
    ))).toThrow(
      "Stage 5 administration delivery operation webhookSubscription.test is incomplete.",
    );
    expect(() => assertStage5AdministrationDeliveryContracts(actual.map(
      (entry) => entry.operationId === "webhookSubscription.test"
        ? { ...entry, controlPageIds: ["payments"] }
        : entry,
    ))).toThrow(
      "Stage 5 administration delivery operation webhookSubscription.test is incomplete.",
    );
    expect(() => assertStage5AdministrationDeliveryContracts(actual.map(
      (entry) => entry.operationId === "webhookSubscription.test"
        ? { ...entry, controlPageIds: ["webhooks", "payments"] }
        : entry,
    ))).toThrow(
      "Stage 5 administration delivery operation webhookSubscription.test is incomplete.",
    );
  });
});
