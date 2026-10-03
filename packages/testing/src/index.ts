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
export {
  STAGE_3_BROWSER_SCENARIO_IDS,
  STAGE_3_DATABASE_TARGETS,
  STAGE_3_HEADLESS_SCENARIO_IDS,
  STAGE_3_PUBLIC_SURFACE_IDS,
  STAGE_3_PUBLIC_SURFACE_ROWS,
  assertStage3PublicSurfaceMatrix,
  type Stage3DatabaseTarget,
  type Stage3PublicSurfaceId,
  type Stage3PublicSurfaceRow,
} from "./stage-3/public-surface-matrix.js";
export {
  STAGE_4_CALENDAR_PROTOCOL_IDS,
  STAGE_4_CLIENT_PROFILE_IDS,
  STAGE_4_CREDENTIAL_AND_GRANT_IDS,
  STAGE_4_DATABASE_TARGETS,
  STAGE_4_IDENTITY_CALENDAR_ROWS,
  STAGE_4_IDENTITY_CALENDAR_SURFACE_IDS,
  assertStage4IdentityCalendarMatrix,
  type Stage4CalendarProtocolId,
  type Stage4ClientProfileId,
  type Stage4CredentialAndGrantId,
  type Stage4DatabaseTarget,
  type Stage4IdentityCalendarRow,
  type Stage4IdentityCalendarSurfaceId,
} from "./stage-4/identity-calendar-matrix.js";
export {
  STAGE_4_1_CALDAV_CLIENT_OPERATIONS,
  STAGE_4_1_CALDAV_CLIENT_PROFILE_IDS,
  validateStage41CalDavClientEvidence,
  type Stage41CalDavClientOperation,
  type Stage41CalDavClientProfileId,
  type Stage41CalDavClientProfileTarget,
} from "./stage-4-1/caldav-client-evidence.js";

export const packageName = "@reserbase/testing" as const;
