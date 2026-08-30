export {
  createDatabaseFixture,
  type DatabaseFixture,
  type DatabaseFixtureDataSourceConfiguration,
  type DatabaseFixtureDialect,
} from "./database-fixture.js";
export {
  createTenantIsolationContractCases,
  type TenantIsolationChildFamily,
  type TenantIsolationChildFamilyName,
  type TenantIsolationContractCase,
  type TenantIsolationContractHarness,
  type TenantIsolationObservation,
} from "./tenant-isolation-contract.js";
export {
  createReservationEngineContractCases,
  type ReservationDatabaseDialect,
  type ReservationDatabaseProcessMode,
  type ReservationEngineContractCase,
  type ReservationEngineContractHarness,
  type ReservationFragmentCounts,
  type ReservationMigrationObjectSet,
  type ReservationMigrationSnapshot,
  type ReservationNamespaceMode,
  type ReservationProcessEvidence,
  type ReservationRetryAttempt,
} from "./reservation-engine-contract.js";
export {
  startProductionHost,
  withProductionHost,
  type ProductionHost,
  type ProductionHostCommand,
  type ProductionHostContext,
  type ProductionHostOptions,
} from "./browser/production-host.js";
export {
  runAgentBrowserSmoke,
  type AgentBrowserCommandEvidence,
  type AgentBrowserSmokeEvidence,
  type AgentBrowserSmokeOptions,
} from "./browser/agent-browser.js";
export {
  STAGE_2_1_EXTENSION_CAPABILITIES,
  STAGE_2_1_FIXTURE_SCENARIOS,
  STAGE_2_1_PRODUCTION_HOSTS,
  STAGE_2_1_READINESS_IDS,
  assertStage21Readiness,
  type Stage21HostObservation,
  type Stage21ReadinessId,
  type Stage21ReadinessObservation,
  type Stage21ReadinessRow,
} from "./stage-2-1/readiness-matrix.js";

export const packageName = "@reserbase/testing" as const;
