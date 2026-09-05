import { describe, expect, test } from "vitest";

import {
  STAGE_2_1_EXTENSION_CAPABILITIES,
  STAGE_2_1_FIXTURE_SCENARIOS,
  STAGE_2_1_PRODUCTION_HOSTS,
  STAGE_2_1_READINESS_IDS,
  assertStage21Readiness,
  type Stage21ReadinessObservation,
} from "../src/stage-2-1/readiness-matrix.js";

const operationIds = Object.freeze(Array.from(
  { length: 72 },
  (_, index) => `family.operation${index}`,
));

function observation(): Stage21ReadinessObservation {
  return {
    fixtureScenarios: STAGE_2_1_FIXTURE_SCENARIOS,
    catalogAuthorizationMigrations: ["postgres:10", "mysql:10", "sqlite:10"],
    systemOperationMigrations: ["postgres:11", "mysql:11", "sqlite:11"],
    permissionIds: Array.from({ length: 29 }, (_, index) => `permission-${index}`),
    operationCatalogIds: operationIds,
    authorizationOperationIds: operationIds,
    serviceOperationIds: operationIds,
    serviceContractOperationIds: operationIds,
    idempotencyRequirements: Object.freeze(Object.fromEntries(
      operationIds.map((operationId, index) => [operationId, index < 18]),
    )),
    operationScopeKinds: ["SYSTEM", "ORGANIZATION"],
    applicationResultCategories: ["VALUE", "CREATED", "ACCEPTED", "EMPTY"],
    transportNeutral: true,
    defaultMountPaths: {
      apiPath: "/api/reserbase/v1",
      administrationPath: "/admin/reserbase",
      caldavPath: "/reserbase/dav",
    },
    customMountPathsShared: true,
    extensionCapabilities: STAGE_2_1_EXTENSION_CAPABILITIES,
    composedOpenApiAvailable: true,
    autoServiceUsesPublicDefinition: true,
    productionHosts: Object.freeze(Object.fromEntries(
      STAGE_2_1_PRODUCTION_HOSTS.map((host) => [host, {
        apiShim: true,
        browserScript: true,
        buildScript: true,
        page: true,
        startScript: true,
      }]),
    )),
    browserHarness: {
      accessibilitySnapshot: true,
      batchBail: true,
      capturedDiagnostics: true,
      closeAlways: true,
      isolatedDatabase: true,
      jsonOutput: true,
      localhostAllowlist: true,
      temporaryPort: true,
      uniqueSession: true,
    },
  };
}

describe("Stage 2.1 readiness matrix", () => {
  test("returns every readiness row in the stable order", () => {
    const rows = assertStage21Readiness(observation());

    expect(rows).toEqual(STAGE_2_1_READINESS_IDS.map((id) => ({
      id,
      status: "READY",
    })));
    expect(Object.isFrozen(rows)).toBe(true);
  });

  test("rejects operation, migration, host, and browser coverage gaps", () => {
    const valid = observation();

    expect(() => assertStage21Readiness({
      ...valid,
      operationCatalogIds: valid.operationCatalogIds.slice(1),
    })).toThrow("operation-catalog");
    expect(() => assertStage21Readiness({
      ...valid,
      serviceContractOperationIds: valid.serviceContractOperationIds.slice(1),
    })).toThrow("public-operation-services");
    expect(() => assertStage21Readiness({
      ...valid,
      catalogAuthorizationMigrations: ["postgres:10", "sqlite:10"],
    })).toThrow("catalog-authorization-persistence");
    expect(() => assertStage21Readiness({
      ...valid,
      productionHosts: { academy: valid.productionHosts.academy! },
    })).toThrow("production-hosts");
    expect(() => assertStage21Readiness({
      ...valid,
      browserHarness: { ...valid.browserHarness, closeAlways: false },
    })).toThrow("agent-browser-smoke");
  });
});
