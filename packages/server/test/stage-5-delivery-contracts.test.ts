import {
  STAGE_5_DELIVERY_OPERATION_CONTRACTS,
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
  test("matches observable permission, idempotency, scope, service, and route ownership", () => {
    const definitions = new Map<string, (typeof CORE_OPERATION_CATALOG)[number]>(CORE_OPERATION_CATALOG.map((definition) => [
      definition.operationId,
      definition,
    ]));
    const routeIds = new Set<string>(CORE_ROUTES.map(({ operationId }) => operationId));
    const services = operationServices();
    for (const expected of STAGE_5_DELIVERY_OPERATION_CONTRACTS) {
      const definition = definitions.get(expected.operationId)!;
      const permissionIds = new Set(definition.authorization.alternatives.flatMap(
        ({ permissionIds }) => permissionIds,
      ));
      expect(permissionIds, expected.operationId).toContain(expected.permissionId);
      expect({
        operationId: definition.operationId,
        idempotency: definition.resultPolicy === "ONE_TIME_SECRET"
          ? "UNSUPPORTED"
          : !definition.mutation
            ? "NOT_APPLICABLE"
            : definition.idempotencyRequired
              ? "REQUIRED"
              : "OPTIONAL",
        organizationContextRequired: definition.organizationContextRequired,
        serviceEntry: Object.hasOwn(services, expected.operationId),
        routeEntry: routeIds.has(expected.operationId),
      }, expected.operationId).toEqual({
        operationId: expected.operationId,
        idempotency: expected.idempotency,
        organizationContextRequired: true,
        serviceEntry: true,
        routeEntry: true,
      });
    }
  });
});
