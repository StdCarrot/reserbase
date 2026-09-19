export const STAGE_2_1_FIXTURE_SCENARIOS = Object.freeze([
  "academy",
  "auto-service",
  "clinic",
  "meeting-room",
  "museum",
  "salon",
] as const);

export const STAGE_2_1_PRODUCTION_HOSTS = Object.freeze([
  "academy",
  "museum",
  "salon",
] as const);

export const STAGE_2_1_EXTENSION_CAPABILITIES = Object.freeze([
  "administrationNavigation",
  "entities",
  "healthIndicators",
  "migrations",
  "permissions",
  "postCommitEffects",
  "preCommitValidators",
  "routes",
  "schemas",
] as const);

export const STAGE_2_1_READINESS_IDS = Object.freeze([
  "stage-2-regression",
  "catalog-authorization-persistence",
  "operation-catalog",
  "authorization-ownership",
  "operation-scope-and-outcome",
  "public-operation-services",
  "mount-paths",
  "extension-composition",
  "auto-service-extension-reuse",
  "production-hosts",
  "agent-browser-smoke",
] as const);

export type Stage21ReadinessId = (typeof STAGE_2_1_READINESS_IDS)[number];

export interface Stage21HostObservation {
  readonly apiShim: boolean;
  readonly browserScript: boolean;
  readonly buildScript: boolean;
  readonly page: boolean;
  readonly startScript: boolean;
}

export interface Stage21ReadinessObservation {
  readonly fixtureScenarios: readonly string[];
  readonly catalogAuthorizationMigrations: readonly string[];
  readonly systemOperationMigrations: readonly string[];
  readonly permissionIds: readonly string[];
  readonly operationCatalogIds: readonly string[];
  readonly authorizationOperationIds: readonly string[];
  readonly serviceOperationIds: readonly string[];
  readonly serviceContractOperationIds: readonly string[];
  readonly idempotencyRequirements: Readonly<Record<string, boolean>>;
  readonly operationScopeKinds: readonly string[];
  readonly applicationResultCategories: readonly string[];
  readonly transportNeutral: boolean;
  readonly defaultMountPaths: Readonly<{
    apiPath: string;
    administrationPath: string;
    caldavPath: string;
  }>;
  readonly customMountPathsShared: boolean;
  readonly extensionCapabilities: readonly string[];
  readonly composedOpenApiAvailable: boolean;
  readonly autoServiceUsesPublicDefinition: boolean;
  readonly productionHosts: Readonly<Record<string, Stage21HostObservation>>;
  readonly browserHarness: Readonly<{
    accessibilitySnapshot: boolean;
    batchBail: boolean;
    capturedDiagnostics: boolean;
    closeAlways: boolean;
    isolatedDatabase: boolean;
    jsonOutput: boolean;
    localhostAllowlist: boolean;
    temporaryPort: boolean;
    uniqueSession: boolean;
  }>;
}

export interface Stage21ReadinessRow {
  readonly id: Stage21ReadinessId;
  readonly status: "READY";
}

function sameValues(actual: readonly string[], expected: readonly string[]) {
  return actual.length === expected.length
    && actual.every((value, index) => value === expected[index]);
}

function sorted(values: readonly string[]) {
  return [...values].sort((left, right) => left.localeCompare(right));
}

function assert(condition: boolean, id: Stage21ReadinessId, detail: string) {
  if (!condition) {
    throw new Error(`Stage 2.1 readiness failed for ${id}: ${detail}`);
  }
}

function ready(id: Stage21ReadinessId): Stage21ReadinessRow {
  return Object.freeze({ id, status: "READY" });
}

export function assertStage21Readiness(
  observation: Stage21ReadinessObservation,
): readonly Stage21ReadinessRow[] {
  const rows: Stage21ReadinessRow[] = [];
  const expectedFixtures = sorted(STAGE_2_1_FIXTURE_SCENARIOS);
  assert(
    sameValues(sorted(observation.fixtureScenarios), expectedFixtures),
    "stage-2-regression",
    "all six representative fixtures must be present",
  );
  rows.push(ready("stage-2-regression"));

  assert(
    sameValues(sorted(observation.catalogAuthorizationMigrations), [
      "mysql:10",
      "postgres:10",
      "sqlite:10",
    ])
    && sameValues(sorted(observation.systemOperationMigrations), [
      "mysql:11",
      "postgres:11",
      "sqlite:11",
    ]),
    "catalog-authorization-persistence",
    "migration 10 and migration 11 must exist for every supported dialect",
  );
  rows.push(ready("catalog-authorization-persistence"));

  const operationIds = observation.operationCatalogIds;
  const idempotencyEntries = Object.entries(observation.idempotencyRequirements);
  assert(
    operationIds.length >= 72
    && new Set(operationIds).size === operationIds.length
    && sameValues(Object.keys(observation.idempotencyRequirements), operationIds)
    && idempotencyEntries.filter(([, required]) => required).length >= 18,
    "operation-catalog",
    "the 72-operation and 18-idempotent-operation Stage 2.1 baselines are required",
  );
  rows.push(ready("operation-catalog"));

  assert(
    observation.permissionIds.length >= 29
    && new Set(observation.permissionIds).size === observation.permissionIds.length
    && sameValues(observation.authorizationOperationIds, operationIds),
    "authorization-ownership",
    "every operation must have one authorization definition backed by the permission registry",
  );
  rows.push(ready("authorization-ownership"));

  assert(
    sameValues(sorted(observation.operationScopeKinds), ["ORGANIZATION", "SYSTEM"])
    && sameValues(sorted(observation.applicationResultCategories), [
      "ACCEPTED",
      "CREATED",
      "EMPTY",
      "VALUE",
    ])
    && observation.transportNeutral,
    "operation-scope-and-outcome",
    "system and organization scopes must return transport-neutral application outcomes",
  );
  rows.push(ready("operation-scope-and-outcome"));

  assert(
    sameValues(observation.serviceOperationIds, operationIds)
    && observation.serviceContractOperationIds.length === operationIds.length
    && new Set(observation.serviceContractOperationIds).size
      === operationIds.length
    && sameValues(
      sorted(observation.serviceContractOperationIds),
      sorted(operationIds),
    ),
    "public-operation-services",
    "the exhaustive service registry and concrete service contracts must "
      + "match the operation catalog",
  );
  rows.push(ready("public-operation-services"));

  assert(
    observation.defaultMountPaths.apiPath === "/api/reserbase/v1"
    && observation.defaultMountPaths.administrationPath === "/admin/reserbase"
    && observation.defaultMountPaths.caldavPath === "/reserbase/dav"
    && observation.customMountPathsShared,
    "mount-paths",
    "default and custom mount paths must share one immutable contract",
  );
  rows.push(ready("mount-paths"));

  assert(
    sameValues(
      sorted(observation.extensionCapabilities),
      sorted(STAGE_2_1_EXTENSION_CAPABILITIES),
    ) && observation.composedOpenApiAvailable,
    "extension-composition",
    "the complete extension definition and composed OpenAPI boundary are required",
  );
  rows.push(ready("extension-composition"));

  assert(
    observation.autoServiceUsesPublicDefinition,
    "auto-service-extension-reuse",
    "the auto-service fixture must use the public extension definition",
  );
  rows.push(ready("auto-service-extension-reuse"));

  const hostNames = sorted(Object.keys(observation.productionHosts));
  assert(
    sameValues(hostNames, sorted(STAGE_2_1_PRODUCTION_HOSTS))
    && Object.values(observation.productionHosts).every((host) => (
      host.apiShim
      && host.browserScript
      && host.buildScript
      && host.page
      && host.startScript
    )),
    "production-hosts",
    "salon, museum, and academy must expose complete production host scaffolds",
  );
  rows.push(ready("production-hosts"));

  assert(
    Object.values(observation.browserHarness).every(Boolean),
    "agent-browser-smoke",
    "the smoke harness must retain lifecycle, isolation, inspection, and close evidence",
  );
  rows.push(ready("agent-browser-smoke"));

  assert(
    sameValues(rows.map(({ id }) => id), STAGE_2_1_READINESS_IDS),
    "agent-browser-smoke",
    "the readiness result must cover every required row",
  );
  return Object.freeze(rows);
}
