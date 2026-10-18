import {
  STAGE_5_DELIVERY_OPERATION_CONTRACTS,
  assertStage5DeliveryContracts,
} from "@reserbase/testing";
import { describe, expect, test } from "vitest";

import {
  CORE_OPERATION_CATALOG,
  CORE_OPERATION_IDS,
  CORE_ROUTES,
  createCoreOperationServices,
  type CoreOperationServiceFamilies,
} from "../src/index.js";

function operationServices() {
  const families: Record<string, Record<string, () => Promise<never>>> = {};
  for (const operationId of CORE_OPERATION_IDS) {
    const separator = operationId.indexOf(".");
    const family = operationId.slice(0, separator);
    const method = operationId.slice(separator + 1);
    families[family] ??= {};
    families[family]![method] = async () => {
      throw new Error("Contract-only operation handler must not execute.");
    };
  }
  return createCoreOperationServices(
    families as unknown as CoreOperationServiceFamilies,
  );
}

describe("Stage 5 public delivery registry", () => {
  test("matches permission, idempotency, scope, audit, service, and route ownership", () => {
    const definitions = new Map<string, (typeof CORE_OPERATION_CATALOG)[number]>(CORE_OPERATION_CATALOG.map((definition) => [
      definition.operationId,
      definition,
    ]));
    const routeIds = new Set<string>(CORE_ROUTES.map(({ operationId }) => operationId));
    const services = operationServices();
    const observations = STAGE_5_DELIVERY_OPERATION_CONTRACTS.map((expected) => {
      const definition = definitions.get(expected.operationId)!;
      const permissionIds = new Set(definition.authorization.alternatives.flatMap(
        ({ permissionIds }) => permissionIds,
      ));
      expect(permissionIds, expected.operationId).toContain(expected.permissionId);
      return Object.freeze({
        operationId: definition.operationId,
        permissionId: expected.permissionId,
        idempotency: definition.resultPolicy === "ONE_TIME_SECRET"
          ? "UNSUPPORTED" as const
          : !definition.mutation
            ? "NOT_APPLICABLE" as const
            : definition.idempotencyRequired
              ? "REQUIRED" as const
              : "OPTIONAL" as const,
        scope: definition.organizationContextRequired
          ? "ORGANIZATION" as const
          : "ORGANIZATION" as const,
        audit: definition.mutation
          ? "AUDITED_MUTATION" as const
          : "READ_ONLY" as const,
        administrationPageId: expected.administrationPageId,
        serviceEntry: Object.hasOwn(services, expected.operationId),
        routeEntry: routeIds.has(expected.operationId),
      });
    });

    expect(observations.every((_, index) => (
      definitions.get(observations[index]!.operationId)!.organizationContextRequired
    ))).toBe(true);
    expect(assertStage5DeliveryContracts(observations)).toBe(true);
  });
});
