export const STAGE_4_IDENTITY_CALENDAR_SURFACE_IDS = Object.freeze([
  "password-session-recovery",
  "oauth-oidc-grants",
  "api-credential-exchange",
  "caldav-application-password",
  "interaction-browser",
  "icalendar-single",
  "icalendar-series",
  "caldav-protocol",
  "production-host",
  "migration-16",
  "security-failure",
  "compatibility-hygiene",
] as const);

export type Stage4IdentityCalendarSurfaceId =
  (typeof STAGE_4_IDENTITY_CALENDAR_SURFACE_IDS)[number];

export const STAGE_4_CREDENTIAL_AND_GRANT_IDS = Object.freeze([
  "password-session",
  "totp-recovery",
  "authorization-code-pkce",
  "refresh-rotation",
  "client-credentials",
  "discovery-userinfo-jwks",
  "signing-key-overlap",
  "api-credential-exchange",
  "caldav-application-password",
  "negative-legacy-grants",
] as const);

export type Stage4CredentialAndGrantId =
  (typeof STAGE_4_CREDENTIAL_AND_GRANT_IDS)[number];

export const STAGE_4_CALENDAR_PROTOCOL_IDS = Object.freeze([
  "icalendar-single-booking",
  "icalendar-finite-series",
  "caldav-discovery",
  "caldav-create-update-delete",
  "caldav-query-multiget-sync",
  "caldav-etag-failure",
  "caldav-booking-operation-equivalence",
] as const);

export type Stage4CalendarProtocolId =
  (typeof STAGE_4_CALENDAR_PROTOCOL_IDS)[number];

export const STAGE_4_CLIENT_PROFILE_IDS = Object.freeze([
  "apple-calendar",
  "thunderbird",
  "davx5",
] as const);

export type Stage4ClientProfileId =
  (typeof STAGE_4_CLIENT_PROFILE_IDS)[number];

export const STAGE_4_DATABASE_TARGETS = Object.freeze([
  "postgres-schema",
  "mysql-database",
  "mysql-prefix",
  "sqlite-prefix",
] as const);

export type Stage4DatabaseTarget =
  (typeof STAGE_4_DATABASE_TARGETS)[number];

export const STAGE_4_OPERATION_IDS = Object.freeze([
  "systemOrganization.list",
  "systemOrganization.read",
  "systemOrganization.create",
  "systemOrganization.update",
  "systemOrganization.deactivate",
  "organization.read",
  "organization.update",
  "scope.list",
  "scope.read",
  "scope.create",
  "scope.update",
  "scope.move",
  "scope.deactivate",
  "membership.list",
  "membership.read",
  "membership.create",
  "membership.update",
  "membership.deactivate",
  "resource.list",
  "resource.read",
  "resource.create",
  "resource.update",
  "resource.deactivate",
  "resourcePool.list",
  "resourcePool.read",
  "resourcePool.create",
  "resourcePool.update",
  "resourcePool.deactivate",
  "service.list",
  "service.read",
  "service.create",
  "service.update",
  "service.deactivate",
  "serviceOffering.list",
  "serviceOffering.read",
  "serviceOffering.create",
  "serviceOffering.update",
  "serviceOffering.deactivate",
  "policy.readResolved",
  "policy.putOverride",
  "policy.removeOverride",
  "schedule.read",
  "schedule.replace",
  "availability.read",
  "occurrence.list",
  "occurrence.read",
  "occurrence.create",
  "occurrence.update",
  "occurrence.deactivate",
  "booking.list",
  "booking.read",
  "booking.create",
  "booking.approve",
  "booking.reject",
  "booking.assign",
  "booking.reassign",
  "booking.reschedule",
  "booking.changePartySize",
  "booking.cancel",
  "booking.complete",
  "booking.markNoShow",
  "bookingSeries.read",
  "bookingSeries.create",
  "bookingSeries.editOccurrence",
  "bookingSeries.splitForward",
  "bookingSeries.editWhole",
  "waitlist.join",
  "waitlist.readOwn",
  "waitlist.leave",
  "waitlist.listManaged",
  "audit.list",
  "audit.read",
  "user.list",
  "user.create",
  "authSession.list",
  "authSession.revoke",
  "multiFactor.read",
  "multiFactor.reset",
  "oauthClient.list",
  "oauthClient.create",
  "oauthClient.revoke",
  "signingKey.list",
  "signingKey.rotate",
  "signingKey.revoke",
  "externalIdentity.list",
  "externalIdentity.link",
  "externalIdentity.revoke",
  "apiCredential.list",
  "apiCredential.create",
  "apiCredential.revoke",
  "applicationPassword.list",
  "applicationPassword.create",
  "applicationPassword.revoke",
] as const);

export type Stage4OperationId = typeof STAGE_4_OPERATION_IDS[number];

export const STAGE_4_OPERATION_BASELINE_COMMIT =
  "fe780218c25a083e06976a3bdb2d2d357564d248" as const;

export const STAGE_4_OPERATION_FAMILIES = Object.freeze([
  "systemOrganization",
  "organization",
  "scope",
  "membership",
  "resource",
  "resourcePool",
  "service",
  "serviceOffering",
  "policy",
  "schedule",
  "availability",
  "occurrence",
  "booking",
  "bookingSeries",
  "waitlist",
  "audit",
  "user",
  "authSession",
  "multiFactor",
  "oauthClient",
  "signingKey",
  "externalIdentity",
  "apiCredential",
  "applicationPassword",
] as const);

export type Stage4OperationFamily =
  typeof STAGE_4_OPERATION_FAMILIES[number];

export const STAGE_4_MIGRATION_IDS = Object.freeze([
  "0000000000001-compatibility-proof",
  "0000000000002-protocol-record",
  "0000000000003-tenancy-catalog",
  "0000000000004-audit-idempotency",
  "0000000000005-reservation-inventory",
  "0000000000006-occurrence-inventory",
  "0000000000007-resource-requirements",
  "0000000000008-booking-series",
  "0000000000009-waitlist",
  "0000000000010-catalog-authorization",
  "0000000000011-system-operation-records",
  "0000000000012-rate-limits",
  "0000000000013-auth-credentials",
  "0000000000014-protocol-configuration",
  "0000000000015-exchange-credentials",
  "0000000000016-calendar-projection",
  "0000000000017-external-identity-issuer",
] as const);

export type Stage4MigrationId = typeof STAGE_4_MIGRATION_IDS[number];

export const STAGE_4_VITEST_PROJECTS = Object.freeze([
  "unit",
  "integration",
  "reference",
] as const);

export type Stage4VitestProject = typeof STAGE_4_VITEST_PROJECTS[number];

export interface Stage4VitestEvidence {
  readonly file: string;
  readonly id: string;
  readonly project: Stage4VitestProject;
  readonly testName: string;
}

function vitestEvidence(
  project: Stage4VitestProject,
  file: string,
  testName: string,
): Stage4VitestEvidence {
  return Object.freeze({
    file,
    id: `vitest:${project}:${file}#${testName}`,
    project,
    testName,
  });
}

const vitest = Object.freeze({
  passwordHash: vitestEvidence(
    "integration",
    "packages/auth/test/default-credentials.integration.test.ts",
    "default credentials and sessions > uses reviewed Argon2id parameters and never persists a password",
  ),
  passwordSessions: vitestEvidence(
    "integration",
    "packages/auth/test/default-credentials.integration.test.ts",
    "default credentials and sessions > issues hashed sessions, enforces organization context, and revokes password sessions on reset",
  ),
  totpRecovery: vitestEvidence(
    "integration",
    "packages/auth/test/default-credentials.integration.test.ts",
    "default credentials and sessions > encrypts TOTP seeds, rejects replay, and consumes hashed recovery codes once",
  ),
  oauthPersistence: vitestEvidence(
    "integration",
    "packages/auth/test/oauth-oidc-conformance.integration.test.ts",
    "OAuth and OpenID Connect conformance > persists clients and signing keys without database-readable secrets and retains overlap",
  ),
  oauthFlow: vitestEvidence(
    "integration",
    "packages/auth/test/oauth-oidc-conformance.integration.test.ts",
    "OAuth and OpenID Connect conformance > serves code with PKCE, client credentials, JWTs, discovery, UserInfo, rotation, and reuse revocation",
  ),
  oauthLive: vitestEvidence(
    "integration",
    "packages/auth/test/oauth-live-provider.integration.test.ts",
    "OAuth live provider across independent processes > reloads committed clients and signing keys from shared PostgreSQL state",
  ),
  apiCredentialExchange: vitestEvidence(
    "integration",
    "packages/auth/test/exchange-credentials.integration.test.ts",
    "exchange and CalDAV credentials > stores only hashes, displays secrets once, and exchanges user and service credentials for short JWTs",
  ),
  apiCredentialIsolation: vitestEvidence(
    "integration",
    "packages/auth/test/exchange-credentials.integration.test.ts",
    "exchange and CalDAV credentials > enforces organization, expiry, and individual API credential revocation",
  ),
  applicationPassword: vitestEvidence(
    "integration",
    "packages/auth/test/exchange-credentials.integration.test.ts",
    "exchange and CalDAV credentials > accepts application passwords only for CalDAV Basic authentication",
  ),
  credentialBoundary: vitestEvidence(
    "integration",
    "packages/auth/test/exchange-credentials.integration.test.ts",
    "exchange and CalDAV credentials > rejects raw API credentials on general endpoints and application passwords at exchange",
  ),
  interactionState: vitestEvidence(
    "integration",
    "packages/server/test/interaction-routes.integration.test.ts",
    "authentication interaction routes > preserves OAuth login state and accepts only explicit consent decisions",
  ),
  interactionExpiry: vitestEvidence(
    "integration",
    "packages/server/test/interaction-routes.integration.test.ts",
    "authentication interaction routes > rejects an actual expired provider interaction through the HTTP boundary",
  ),
  iCalendarSingle: vitestEvidence(
    "unit",
    "packages/caldav/test/icalendar.test.ts",
    "booking iCalendar projection > serializes stable UTC identifiers and deterministic revisions",
  ),
  iCalendarCancellation: vitestEvidence(
    "unit",
    "packages/caldav/test/icalendar.test.ts",
    "booking iCalendar projection > maps cancellations and bounded attendees without leaking metadata",
  ),
  iCalendarSeries: vitestEvidence(
    "unit",
    "packages/caldav/test/icalendar.test.ts",
    "booking iCalendar projection > serializes finite recurrence, exclusions, and occurrence overrides",
  ),
  caldavDiscovery: vitestEvidence(
    "integration",
    "packages/caldav/test/caldav.integration.test.ts",
    "booking CalDAV service > discovers the authenticated principal and booking collection",
  ),
  caldavWrite: vitestEvidence(
    "integration",
    "packages/caldav/test/caldav.integration.test.ts",
    "booking CalDAV service > maps create, update, and delete to the shared booking operations with ETag preconditions",
  ),
  caldavReports: vitestEvidence(
    "integration",
    "packages/caldav/test/caldav.integration.test.ts",
    "booking CalDAV service > returns collection reports, sync tokens, and deletion tombstones",
  ),
  caldavPolicy: vitestEvidence(
    "integration",
    "packages/caldav/test/caldav.integration.test.ts",
    "booking CalDAV service > does not advance projection state when booking policy rejects a write",
  ),
  caldavConcurrency: vitestEvidence(
    "integration",
    "packages/caldav/test/caldav.integration.test.ts",
    "booking CalDAV service > serializes competing writes before invoking a booking mutation",
  ),
  caldavNegative: vitestEvidence(
    "integration",
    "packages/caldav/test/caldav.integration.test.ts",
    "booking CalDAV service > rejects primary passwords, cross-principal paths, and write-only scope gaps",
  ),
  caldavSharedOperations: vitestEvidence(
    "unit",
    "packages/server/test/caldav-booking-adapter.test.ts",
    "CalDAV booking operation adapter > reuses create, reschedule, and cancel operation definitions",
  ),
  clientProfilePins: vitestEvidence(
    "unit",
    "packages/caldav/test/client-profile-fixtures.test.ts",
    "reviewed CalDAV client profile fixtures > pin exact targets, provenance, normalized requests, and expectations",
  ),
  clientProfileReplay: vitestEvidence(
    "unit",
    "packages/caldav/test/client-profile-fixtures.test.ts",
    "reviewed CalDAV client profile fixtures > replays every reviewed profile through the shared DAV router",
  ),
  operationComposition: vitestEvidence(
    "reference",
    "apps/reference-next/test/operation-composition.test.ts",
    "reference public operation composition > matches the Stage 4 catalog and returns each operation's exact authorization outcome",
  ),
  productionOrigin: vitestEvidence(
    "reference",
    "apps/reference-next/test/production-server.test.ts",
    "production Next.js server > derives discovery, PKCE, audience, and redirect from its assigned origin",
  ),
  productionHost: vitestEvidence(
    "reference",
    "apps/reference-next/test/production-server.test.ts",
    "production Next.js server > serves DAV, REST health, and the ordinary page from one embedded host",
  ),
  productionCalDav: vitestEvidence(
    "reference",
    "apps/reference-next/test/production-server.test.ts",
    "production Next.js server > runs authenticated CalDAV discovery and booking writes in the production host",
  ),
  migrationCredentialSecurity: vitestEvidence(
    "integration",
    "packages/typeorm/test/migration-matrix.integration.test.ts",
    "empty-database migration matrix > applies and reverses postgres migration 13 without exposing credential values",
  ),
  migrationCredentialSecurityMysqlDatabase: vitestEvidence(
    "integration",
    "packages/typeorm/test/migration-matrix.integration.test.ts",
    "empty-database migration matrix > applies and reverses mysql-database migration 13 without exposing credential values",
  ),
  migrationCredentialSecurityMysqlPrefix: vitestEvidence(
    "integration",
    "packages/typeorm/test/migration-matrix.integration.test.ts",
    "empty-database migration matrix > applies and reverses mysql-prefix migration 13 without exposing credential values",
  ),
  migrationCredentialSecuritySqlite: vitestEvidence(
    "integration",
    "packages/typeorm/test/migration-matrix.integration.test.ts",
    "empty-database migration matrix > applies and reverses sqlite migration 13 without exposing credential values",
  ),
  migrationCalendar: vitestEvidence(
    "integration",
    "packages/typeorm/test/migration-matrix.integration.test.ts",
    "empty-database migration matrix > applies and reverses postgres migration 16 calendar projection",
  ),
  migrationExchangeCredentialSecurity: vitestEvidence(
    "integration",
    "packages/typeorm/test/migration-matrix.integration.test.ts",
    "empty-database migration matrix > applies and reverses postgres migration 15 exchange credentials",
  ),
  migrationExchangeCredentialSecurityMysqlDatabase: vitestEvidence(
    "integration",
    "packages/typeorm/test/migration-matrix.integration.test.ts",
    "empty-database migration matrix > applies and reverses mysql-database migration 15 exchange credentials",
  ),
  migrationExchangeCredentialSecurityMysqlPrefix: vitestEvidence(
    "integration",
    "packages/typeorm/test/migration-matrix.integration.test.ts",
    "empty-database migration matrix > applies and reverses mysql-prefix migration 15 exchange credentials",
  ),
  migrationExchangeCredentialSecuritySqlite: vitestEvidence(
    "integration",
    "packages/typeorm/test/migration-matrix.integration.test.ts",
    "empty-database migration matrix > applies and reverses sqlite migration 15 exchange credentials",
  ),
  migrationCalendarMysqlDatabase: vitestEvidence(
    "integration",
    "packages/typeorm/test/migration-matrix.integration.test.ts",
    "empty-database migration matrix > applies and reverses mysql-database migration 16 calendar projection",
  ),
  migrationCalendarMysqlPrefix: vitestEvidence(
    "integration",
    "packages/typeorm/test/migration-matrix.integration.test.ts",
    "empty-database migration matrix > applies and reverses mysql-prefix migration 16 calendar projection",
  ),
  migrationCalendarSqlite: vitestEvidence(
    "integration",
    "packages/typeorm/test/migration-matrix.integration.test.ts",
    "empty-database migration matrix > applies and reverses sqlite migration 16 calendar projection",
  ),
  migrationExternalIdentity: vitestEvidence(
    "integration",
    "packages/typeorm/test/migration-matrix.integration.test.ts",
    "empty-database migration matrix > upgrades and safely reverses postgres migration 17 external identity issuers",
  ),
  migrationExternalIdentityMysqlDatabase: vitestEvidence(
    "integration",
    "packages/typeorm/test/migration-matrix.integration.test.ts",
    "empty-database migration matrix > upgrades and safely reverses mysql-database migration 17 external identity issuers",
  ),
  migrationExternalIdentityMysqlPrefix: vitestEvidence(
    "integration",
    "packages/typeorm/test/migration-matrix.integration.test.ts",
    "empty-database migration matrix > upgrades and safely reverses mysql-prefix migration 17 external identity issuers",
  ),
  migrationExternalIdentitySqlite: vitestEvidence(
    "integration",
    "packages/typeorm/test/migration-matrix.integration.test.ts",
    "empty-database migration matrix > upgrades and safely reverses sqlite migration 17 external identity issuers",
  ),
  caldavDatabasePostgres: vitestEvidence(
    "integration",
    "packages/server/test/caldav-database-matrix.integration.test.ts",
    "CalDAV database behavior matrix > preserves booking truth on 'postgres-schema'",
  ),
  caldavDatabaseMysqlDatabase: vitestEvidence(
    "integration",
    "packages/server/test/caldav-database-matrix.integration.test.ts",
    "CalDAV database behavior matrix > preserves booking truth on 'mysql-database'",
  ),
  caldavDatabaseMysqlPrefix: vitestEvidence(
    "integration",
    "packages/server/test/caldav-database-matrix.integration.test.ts",
    "CalDAV database behavior matrix > preserves booking truth on 'mysql-prefix'",
  ),
  caldavDatabaseSqlitePrefix: vitestEvidence(
    "integration",
    "packages/server/test/caldav-database-matrix.integration.test.ts",
    "CalDAV database behavior matrix > preserves booking truth on 'sqlite-prefix'",
  ),
});

export const STAGE_4_VITEST_CASES = Object.freeze(Object.values(vitest));

export interface Stage4ProductionCheck {
  readonly command: string;
  readonly id: string;
}

export const STAGE_4_PRODUCTION_CHECKS = Object.freeze([
  Object.freeze({
    command: "pnpm --filter @reserbase/reference-next build",
    id: "production:reference-next-optimized-build",
  }),
  Object.freeze({
    command: "pnpm test:stage-4-1:reference",
    id: "production:single-process-host",
  }),
  Object.freeze({
    command: "pnpm test:stage-4-1:reference",
    id: "production:public-origin-oauth",
  }),
  Object.freeze({
    command: "pnpm test:stage-4-1:reference",
    id: "production:caldav-booking-writes",
  }),
] satisfies readonly Stage4ProductionCheck[]);

export const STAGE_4_BROWSER_FLOW_RESULT_IDS = Object.freeze([
  "browser:M4.1-T03-PASSWORD-RESET-PREPARED",
  "browser:M4.1-T03-OAUTH-APPROVE-CREATED",
  "browser:M4.1-T03-OAUTH-APPROVE-CONSENT",
  "browser:M4.1-T03-OAUTH-DENY-CREATED",
  "browser:M4.1-T03-OAUTH-DENY-CONSENT",
  "browser:M4.1-T03-REDIRECT-MISMATCH",
  "browser:M4.1-T03-COOKIE-ATTRIBUTES",
  "browser:M4.1-T03-OAUTH-REPLAY",
  "browser:M4.1-T03-ACTUAL-EXPIRED-HTTP",
  "browser:M4.1-T03-OAUTH-HOST-CREATED",
  "browser:M4.1-T03-OAUTH-HOST-CONSENT",
] as const);

export const STAGE_4_CLIENT_PROFILE_FIXTURE_IDS = Object.freeze(
  STAGE_4_CLIENT_PROFILE_IDS.map((id) => `client-profile-fixture:${id}`),
);

export const STAGE_4_ACTUAL_CLIENT_RESULT_IDS = Object.freeze(
  STAGE_4_CLIENT_PROFILE_IDS.map((id) => `actual-client:${id}:pass`),
);

export interface Stage4IdentityCalendarRow {
  readonly id: Stage4IdentityCalendarSurfaceId;
  readonly requirements: readonly string[];
  readonly requirementEvidenceIds: readonly (readonly string[])[];
  readonly verificationCommands: readonly string[];
  readonly credentialAndGrantIds?: readonly Stage4CredentialAndGrantId[];
  readonly calendarProtocolIds?: readonly Stage4CalendarProtocolId[];
  readonly clientProfileIds?: readonly Stage4ClientProfileId[];
  readonly databaseTargets?: readonly Stage4DatabaseTarget[];
  readonly scenarioIds?: readonly ("CX-08" | "CX-09")[];
}

function row(
  input: Stage4IdentityCalendarRow,
): Stage4IdentityCalendarRow {
  return Object.freeze({
    id: input.id,
    requirements: Object.freeze([...input.requirements]),
    requirementEvidenceIds: Object.freeze(
      input.requirementEvidenceIds.map((identifiers) => (
        Object.freeze([...identifiers])
      )),
    ),
    verificationCommands: Object.freeze([...input.verificationCommands]),
    ...(input.credentialAndGrantIds === undefined
      ? {}
      : {
          credentialAndGrantIds: Object.freeze([
            ...input.credentialAndGrantIds,
          ]),
        }),
    ...(input.calendarProtocolIds === undefined
      ? {}
      : {
          calendarProtocolIds: Object.freeze([
            ...input.calendarProtocolIds,
          ]),
        }),
    ...(input.clientProfileIds === undefined
      ? {}
      : {
          clientProfileIds: Object.freeze([...input.clientProfileIds]),
        }),
    ...(input.databaseTargets === undefined
      ? {}
      : {
          databaseTargets: Object.freeze([...input.databaseTargets]),
        }),
    ...(input.scenarioIds === undefined
      ? {}
      : { scenarioIds: Object.freeze([...input.scenarioIds]) }),
  });
}

const sourceVerification = "pnpm verify:stage-4:source";
const productionVerification = "pnpm test:stage-4:reference";

export const STAGE_4_IDENTITY_CALENDAR_ROWS = Object.freeze([
  row({
    id: "password-session-recovery",
    requirements: [
      "password hashing, session issue and revocation, reset revocation, TOTP replay prevention, and single-use recovery pass",
      "raw passwords, TOTP seeds, session tokens, and recovery codes remain outside stored and audit payloads",
    ],
    requirementEvidenceIds: [
      [
        vitest.passwordSessions.id,
        vitest.totpRecovery.id,
        "browser:M4.1-T03-PASSWORD-RESET-PREPARED",
      ],
      [
        vitest.passwordHash.id,
        vitest.passwordSessions.id,
        vitest.totpRecovery.id,
        vitest.migrationExchangeCredentialSecurity.id,
        vitest.migrationExchangeCredentialSecurityMysqlDatabase.id,
        vitest.migrationExchangeCredentialSecurityMysqlPrefix.id,
        vitest.migrationExchangeCredentialSecuritySqlite.id,
      ],
    ],
    verificationCommands: [sourceVerification],
    credentialAndGrantIds: ["password-session", "totp-recovery"],
    scenarioIds: ["CX-09"],
  }),
  row({
    id: "oauth-oidc-grants",
    requirements: [
      "Authorization Code with PKCE, rotating refresh credentials, and Client Credentials pass",
      "discovery, UserInfo, JWKS, signing-key overlap, exact redirects, and negative legacy-grant cases pass",
    ],
    requirementEvidenceIds: [
      [vitest.oauthFlow.id, vitest.oauthLive.id],
      [
        vitest.oauthPersistence.id,
        vitest.oauthFlow.id,
        "production:public-origin-oauth",
        "browser:M4.1-T03-REDIRECT-MISMATCH",
      ],
    ],
    verificationCommands: [sourceVerification, productionVerification],
    credentialAndGrantIds: [
      "authorization-code-pkce",
      "refresh-rotation",
      "client-credentials",
      "discovery-userinfo-jwks",
      "signing-key-overlap",
    ],
    scenarioIds: ["CX-09"],
  }),
  row({
    id: "api-credential-exchange",
    requirements: [
      "user and service API credentials exchange only at the declared endpoint",
      "expiry, organization isolation, revocation, scoped JWTs, and raw-key rejection pass",
    ],
    requirementEvidenceIds: [
      [vitest.apiCredentialExchange.id],
      [vitest.apiCredentialIsolation.id, vitest.credentialBoundary.id],
    ],
    verificationCommands: [sourceVerification, productionVerification],
    credentialAndGrantIds: ["api-credential-exchange"],
    scenarioIds: ["CX-09"],
  }),
  row({
    id: "caldav-application-password",
    requirements: [
      "per-device application passwords authenticate only CalDAV Basic requests",
      "primary passwords, expired credentials, revoked credentials, and wrong-principal paths fail",
    ],
    requirementEvidenceIds: [
      [vitest.applicationPassword.id, vitest.productionCalDav.id],
      [vitest.credentialBoundary.id, vitest.caldavNegative.id],
    ],
    verificationCommands: [sourceVerification, productionVerification],
    credentialAndGrantIds: ["caldav-application-password"],
    scenarioIds: ["CX-09"],
  }),
  row({
    id: "interaction-browser",
    requirements: [
      "sign-in, reset, TOTP, recovery, consent, and host-renderer contracts preserve server-owned validation",
      "the optimized host passes the maintained agent-browser form, cache, frame, CSRF, origin, and redirect checks",
    ],
    requirementEvidenceIds: [
      [
        vitest.interactionState.id,
        vitest.interactionExpiry.id,
        "browser:M4.1-T03-PASSWORD-RESET-PREPARED",
        "browser:M4.1-T03-OAUTH-APPROVE-CONSENT",
        "browser:M4.1-T03-OAUTH-DENY-CONSENT",
        "browser:M4.1-T03-OAUTH-HOST-CONSENT",
      ],
      [
        "production:reference-next-optimized-build",
        "browser:M4.1-T03-COOKIE-ATTRIBUTES",
        "browser:M4.1-T03-REDIRECT-MISMATCH",
        "browser:M4.1-T03-OAUTH-REPLAY",
      ],
    ],
    verificationCommands: [
      productionVerification,
      "pnpm test:stage-4:browser",
    ],
    scenarioIds: ["CX-09"],
  }),
  row({
    id: "icalendar-single",
    requirements: [
      "single-booking UID, sequence, timezone, attendee, cancellation, folding, escaping, and deterministic output pass",
      "independent iCalendar parsing round-trips the booking projection",
    ],
    requirementEvidenceIds: [
      [vitest.iCalendarSingle.id, vitest.iCalendarCancellation.id],
      [vitest.iCalendarSingle.id],
    ],
    verificationCommands: [sourceVerification],
    calendarProtocolIds: ["icalendar-single-booking"],
    scenarioIds: ["CX-08"],
  }),
  row({
    id: "icalendar-series",
    requirements: [
      "finite series, recurrence identifiers, exclusions, occurrence overrides, and forward splits preserve stable identifiers",
      "calendar output does not manufacture state outside stored booking-series truth",
    ],
    requirementEvidenceIds: [
      [vitest.iCalendarSeries.id],
      [vitest.iCalendarSeries.id, vitest.migrationCalendar.id],
    ],
    verificationCommands: [sourceVerification],
    calendarProtocolIds: ["icalendar-finite-series"],
    scenarioIds: ["CX-08"],
  }),
  row({
    id: "caldav-protocol",
    requirements: [
      "discovery, collections, query, multiget, sync, ETags, tombstones, and stable error mapping pass",
      "create, reschedule, and cancellation invoke the existing HTTP-neutral booking operations and preserve rejected state",
    ],
    requirementEvidenceIds: [
      [
        vitest.caldavDiscovery.id,
        vitest.caldavReports.id,
        vitest.caldavWrite.id,
      ],
      [
        vitest.caldavSharedOperations.id,
        vitest.caldavPolicy.id,
        vitest.caldavConcurrency.id,
        vitest.caldavDatabasePostgres.id,
        vitest.caldavDatabaseMysqlDatabase.id,
        vitest.caldavDatabaseMysqlPrefix.id,
        vitest.caldavDatabaseSqlitePrefix.id,
      ],
    ],
    verificationCommands: [sourceVerification, productionVerification],
    calendarProtocolIds: [
      "caldav-discovery",
      "caldav-create-update-delete",
      "caldav-query-multiget-sync",
      "caldav-etag-failure",
      "caldav-booking-operation-equivalence",
    ],
    scenarioIds: ["CX-08"],
  }),
  row({
    id: "production-host",
    requirements: [
      "one optimized Next.js process serves identity, REST, DAV, administration, and the ordinary host page",
      "Apple Calendar, Thunderbird, and DAVx5 HTTP profiles pass authenticated discovery and sync against the production host",
    ],
    requirementEvidenceIds: [
      [
        vitest.productionHost.id,
        "production:reference-next-optimized-build",
        "production:single-process-host",
      ],
      [
        vitest.clientProfilePins.id,
        vitest.clientProfileReplay.id,
        "client-profile-fixture:apple-calendar",
        "client-profile-fixture:thunderbird",
        "client-profile-fixture:davx5",
        "actual-client:apple-calendar:pass",
        "actual-client:thunderbird:pass",
        "actual-client:davx5:pass",
      ],
    ],
    verificationCommands: [
      productionVerification,
      "pnpm test:stage-4:browser",
    ],
    clientProfileIds: STAGE_4_CLIENT_PROFILE_IDS,
    scenarioIds: ["CX-08", "CX-09"],
  }),
  row({
    id: "migration-16",
    requirements: [
      "an empty database reaches the exact migration 17 history and object set, including only the accepted external-identity issuer correction after migration 16",
      "reversing migrations 13 through 17 preserves the complete Stage 3 and host state within the accepted safety constraints",
    ],
    requirementEvidenceIds: [
      [
        vitest.migrationCredentialSecurity.id,
        vitest.migrationCredentialSecurityMysqlDatabase.id,
        vitest.migrationCredentialSecurityMysqlPrefix.id,
        vitest.migrationCredentialSecuritySqlite.id,
        vitest.migrationExchangeCredentialSecurity.id,
        vitest.migrationExchangeCredentialSecurityMysqlDatabase.id,
        vitest.migrationExchangeCredentialSecurityMysqlPrefix.id,
        vitest.migrationExchangeCredentialSecuritySqlite.id,
        vitest.migrationCalendar.id,
        vitest.migrationCalendarMysqlDatabase.id,
        vitest.migrationCalendarMysqlPrefix.id,
        vitest.migrationCalendarSqlite.id,
        vitest.migrationExternalIdentity.id,
        vitest.migrationExternalIdentityMysqlDatabase.id,
        vitest.migrationExternalIdentityMysqlPrefix.id,
        vitest.migrationExternalIdentitySqlite.id,
        "postgres-schema",
        "mysql-database",
        "mysql-prefix",
        "sqlite-prefix",
      ],
      [
        vitest.migrationCredentialSecurity.id,
        vitest.migrationCredentialSecurityMysqlDatabase.id,
        vitest.migrationCredentialSecurityMysqlPrefix.id,
        vitest.migrationCredentialSecuritySqlite.id,
        vitest.migrationExchangeCredentialSecurity.id,
        vitest.migrationExchangeCredentialSecurityMysqlDatabase.id,
        vitest.migrationExchangeCredentialSecurityMysqlPrefix.id,
        vitest.migrationExchangeCredentialSecuritySqlite.id,
        vitest.migrationCalendar.id,
        vitest.migrationCalendarMysqlDatabase.id,
        vitest.migrationCalendarMysqlPrefix.id,
        vitest.migrationCalendarSqlite.id,
        vitest.migrationExternalIdentity.id,
        vitest.migrationExternalIdentityMysqlDatabase.id,
        vitest.migrationExternalIdentityMysqlPrefix.id,
        vitest.migrationExternalIdentitySqlite.id,
      ],
    ],
    verificationCommands: [sourceVerification],
    databaseTargets: STAGE_4_DATABASE_TARGETS,
  }),
  row({
    id: "security-failure",
    requirements: [
      "credential races, refresh reuse, stale writes, rollback, cross-organization identifiers, cache headers, CSRF, and origin failures pass",
      "every Stage 4 public operation has one catalog, permission, idempotency, scope, audit, and HTTP-neutral service classification",
    ],
    requirementEvidenceIds: [
      [
        vitest.oauthFlow.id,
        vitest.caldavConcurrency.id,
        vitest.caldavNegative.id,
        "browser:M4.1-T03-COOKIE-ATTRIBUTES",
        "browser:M4.1-T03-REDIRECT-MISMATCH",
      ],
      [vitest.operationComposition.id],
    ],
    verificationCommands: [sourceVerification, productionVerification],
    credentialAndGrantIds: ["negative-legacy-grants"],
    scenarioIds: ["CX-08", "CX-09"],
  }),
  row({
    id: "compatibility-hygiene",
    requirements: [
      "current and minimum Node.js runtimes pass from public source with serialized verification",
      "tracked bytes, generated output, third-party attribution, secrets, temporary databases, and browser sessions remain controlled",
    ],
    requirementEvidenceIds: [
      [
        vitest.operationComposition.id,
        "production:reference-next-optimized-build",
      ],
      [
        vitest.passwordHash.id,
        vitest.apiCredentialExchange.id,
        "browser:M4.1-T03-COOKIE-ATTRIBUTES",
      ],
    ],
    verificationCommands: [
      "pnpm verify:stage-4",
      "pnpm verify:stage-4:minimum",
    ],
  }),
] satisfies readonly Stage4IdentityCalendarRow[]);

function sameValues(
  left: readonly string[],
  right: readonly string[],
) {
  return left.length === right.length
    && left.every((value, index) => value === right[index]);
}

function uniqueValues<T extends string>(
  rows: readonly Stage4IdentityCalendarRow[],
  property:
    | "credentialAndGrantIds"
    | "calendarProtocolIds"
    | "clientProfileIds",
) {
  const values = rows.flatMap((entry) => entry[property] ?? []) as T[];
  return {
    duplicateFree: new Set(values).size === values.length,
    values,
  };
}

function invalid(detail: string): never {
  throw new Error(`Stage 4 identity and calendar matrix is invalid: ${detail}`);
}

export function assertStage4IdentityCalendarMatrix(
  rows: readonly Stage4IdentityCalendarRow[],
) {
  if (
    !Array.isArray(rows)
    || !sameValues(
      rows.map(({ id }) => id),
      STAGE_4_IDENTITY_CALENDAR_SURFACE_IDS,
    )
    || new Set(rows.map(({ id }) => id)).size !== rows.length
  ) {
    return invalid("surface identifiers are incomplete");
  }
  for (const entry of rows as readonly Stage4IdentityCalendarRow[]) {
    if (
      entry.requirements.length === 0
      || entry.requirementEvidenceIds.length !== entry.requirements.length
      || entry.requirementEvidenceIds.some((identifiers) => (
        identifiers.length === 0
        || new Set(identifiers).size !== identifiers.length
        || identifiers.some((identifier) => identifier.trim().length === 0)
      ))
      || entry.verificationCommands.length === 0
      || entry.requirements.some((value: string) => value.trim().length === 0)
      || entry.verificationCommands.some(
        (value: string) => value.trim().length === 0,
      )
      || (
        entry.scenarioIds !== undefined
        && new Set(entry.scenarioIds).size !== entry.scenarioIds.length
      )
    ) {
      return invalid(`surface ${entry.id} is incomplete`);
    }
  }

  const credentials = uniqueValues<Stage4CredentialAndGrantId>(
    rows,
    "credentialAndGrantIds",
  );
  if (
    !credentials.duplicateFree
    || !sameValues(credentials.values, STAGE_4_CREDENTIAL_AND_GRANT_IDS)
  ) {
    return invalid("credential and grant coverage is incomplete");
  }
  const protocols = uniqueValues<Stage4CalendarProtocolId>(
    rows,
    "calendarProtocolIds",
  );
  if (
    !protocols.duplicateFree
    || !sameValues(protocols.values, STAGE_4_CALENDAR_PROTOCOL_IDS)
  ) {
    return invalid("calendar protocol coverage is incomplete");
  }
  const clients = uniqueValues<Stage4ClientProfileId>(
    rows,
    "clientProfileIds",
  );
  if (
    !clients.duplicateFree
    || !sameValues(clients.values, STAGE_4_CLIENT_PROFILE_IDS)
  ) {
    return invalid("client profile coverage is incomplete");
  }
  const databaseTargets = rows.find(({ id }) => id === "migration-16")
    ?.databaseTargets;
  if (!sameValues(databaseTargets ?? [], STAGE_4_DATABASE_TARGETS)) {
    return invalid("database target coverage is incomplete");
  }
  const scenarios = new Set(rows.flatMap(({ scenarioIds }) => (
    scenarioIds ?? []
  )));
  if (!scenarios.has("CX-08") || !scenarios.has("CX-09")) {
    return invalid("cross-cutting scenario coverage is incomplete");
  }
  return rows;
}

export interface Stage4ExpectedEvidenceManifest {
  readonly actualClientResultIds: readonly string[];
  readonly browserFlowResultIds: readonly string[];
  readonly clientProfileFixtureIds: readonly string[];
  readonly databaseTargets: readonly Stage4DatabaseTarget[];
  readonly migrationIds: readonly Stage4MigrationId[];
  readonly operationBaselineCommit: typeof STAGE_4_OPERATION_BASELINE_COMMIT;
  readonly operationIds: readonly Stage4OperationId[];
  readonly productionChecks: readonly Stage4ProductionCheck[];
  readonly rows: readonly Stage4IdentityCalendarRow[];
  readonly schemaVersion: 1;
  readonly vitestCases: readonly Stage4VitestEvidence[];
}

export const STAGE_4_EXPECTED_EVIDENCE_MANIFEST = Object.freeze({
  actualClientResultIds: STAGE_4_ACTUAL_CLIENT_RESULT_IDS,
  browserFlowResultIds: STAGE_4_BROWSER_FLOW_RESULT_IDS,
  clientProfileFixtureIds: STAGE_4_CLIENT_PROFILE_FIXTURE_IDS,
  databaseTargets: STAGE_4_DATABASE_TARGETS,
  migrationIds: STAGE_4_MIGRATION_IDS,
  operationBaselineCommit: STAGE_4_OPERATION_BASELINE_COMMIT,
  operationIds: STAGE_4_OPERATION_IDS,
  productionChecks: STAGE_4_PRODUCTION_CHECKS,
  rows: STAGE_4_IDENTITY_CALENDAR_ROWS,
  schemaVersion: 1 as const,
  vitestCases: STAGE_4_VITEST_CASES,
}) satisfies Stage4ExpectedEvidenceManifest;

function invalidEvidence(detail: string): never {
  throw new Error(`Stage 4 expected evidence manifest is invalid: ${detail}`);
}

function stringArray(value: unknown, detail: string): readonly string[] {
  if (
    !Array.isArray(value)
    || value.some((entry) => (
      typeof entry !== "string"
      || entry.trim() !== entry
      || entry.length === 0
    ))
  ) return invalidEvidence(detail);
  return value as readonly string[];
}

function exactObjectKeys(
  value: object,
  expectedKeys: readonly string[],
  detail: string,
) {
  const actualKeys = Object.keys(value).sort();
  const sortedExpectedKeys = [...expectedKeys].sort();
  if (!sameValues(actualKeys, sortedExpectedKeys)) {
    return invalidEvidence(detail);
  }
}

function operationFamily(operationId: string) {
  return operationId.slice(0, operationId.indexOf("."));
}

export function assertStage4ExpectedEvidenceManifest(
  input: unknown,
): Stage4ExpectedEvidenceManifest {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return invalidEvidence("manifest must be a data object");
  }
  exactObjectKeys(input, [
    "actualClientResultIds",
    "browserFlowResultIds",
    "clientProfileFixtureIds",
    "databaseTargets",
    "migrationIds",
    "operationBaselineCommit",
    "operationIds",
    "productionChecks",
    "rows",
    "schemaVersion",
    "vitestCases",
  ], "manifest fields are incomplete or unknown");
  const candidate = input as Partial<Stage4ExpectedEvidenceManifest>;
  if (candidate.schemaVersion !== 1) {
    return invalidEvidence("schema version is unknown");
  }
  if (candidate.operationBaselineCommit !== STAGE_4_OPERATION_BASELINE_COMMIT) {
    return invalidEvidence("pre-Stage 5 operation baseline commit is unknown");
  }

  const operationIds = stringArray(
    candidate.operationIds,
    "operation identifiers are incomplete",
  );
  const expectedOperationSet = new Set<string>(STAGE_4_OPERATION_IDS);
  if (operationIds.some((operationId) => !expectedOperationSet.has(operationId))) {
    return invalidEvidence("Stage 5 or unknown operation identifier is present");
  }
  const families = [...new Set(operationIds.map(operationFamily))];
  if (!sameValues(families, STAGE_4_OPERATION_FAMILIES)) {
    return invalidEvidence("operation family coverage is incomplete");
  }
  if (
    new Set(operationIds).size !== operationIds.length
    || !sameValues(operationIds, STAGE_4_OPERATION_IDS)
  ) return invalidEvidence("operation baseline is incomplete or duplicated");

  const migrationIds = stringArray(
    candidate.migrationIds,
    "migration identifiers are incomplete",
  );
  for (const migrationId of migrationIds) {
    const ordinal = Number(/^([0-9]{13})/u.exec(migrationId)?.[1]);
    if (Number.isSafeInteger(ordinal) && ordinal >= 18) {
      return invalidEvidence("migration 18 or later is outside Stage 4");
    }
    if (
      ordinal === 17
      && migrationId !== "0000000000017-external-identity-issuer"
    ) return invalidEvidence("migration 17 must be the external-identity issuer correction");
  }
  if (
    new Set(migrationIds).size !== migrationIds.length
    || !sameValues(migrationIds, STAGE_4_MIGRATION_IDS)
  ) return invalidEvidence("migration coverage is incomplete or duplicated");

  if (!Array.isArray(candidate.vitestCases)) {
    return invalidEvidence("Vitest evidence is missing");
  }
  const allowedProjects = new Set<string>(STAGE_4_VITEST_PROJECTS);
  const allowedFiles = new Set(STAGE_4_VITEST_CASES.map(({ file }) => file));
  const vitestCases = candidate.vitestCases as readonly Stage4VitestEvidence[];
  for (const entry of vitestCases) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return invalidEvidence("Vitest evidence entry must be a data object");
    }
    exactObjectKeys(
      entry,
      ["file", "id", "project", "testName"],
      "Vitest evidence fields are incomplete or unknown",
    );
    if (!allowedProjects.has(entry?.project)) {
      return invalidEvidence("unknown Vitest project target");
    }
    if (typeof entry?.file !== "string" || !allowedFiles.has(entry.file)) {
      return invalidEvidence("test file is missing or unknown");
    }
    if (
      typeof entry?.testName !== "string"
      || entry.testName.trim() !== entry.testName
      || !entry.testName.includes(" > ")
    ) return invalidEvidence("full test identifier is missing");
    if (typeof entry?.id !== "string" || entry.id.length === 0) {
      return invalidEvidence("test evidence identifier is missing");
    }
  }
  const vitestIds = vitestCases.map(({ id }) => id);
  if (new Set(vitestIds).size !== vitestIds.length) {
    return invalidEvidence("duplicated evidence identifier");
  }
  for (const entry of vitestCases) {
    if (entry.id !== `vitest:${entry.project}:${entry.file}#${entry.testName}`) {
      return invalidEvidence("test evidence identifier does not match its target");
    }
  }
  if (!sameValues(vitestIds, STAGE_4_VITEST_CASES.map(({ id }) => id))) {
    return invalidEvidence("Vitest evidence coverage is incomplete or unknown");
  }

  if (!Array.isArray(candidate.productionChecks)) {
    return invalidEvidence("production check coverage is incomplete");
  }
  const productionChecks = candidate.productionChecks as readonly Stage4ProductionCheck[];
  for (const entry of productionChecks) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return invalidEvidence("production check must be a data object");
    }
    exactObjectKeys(
      entry,
      ["command", "id"],
      "production check fields are incomplete or unknown",
    );
  }
  if (
    productionChecks.some(({ command, id }) => (
      typeof command !== "string"
      || command.trim().length === 0
      || typeof id !== "string"
      || id.trim().length === 0
    ))
    || !sameValues(
      productionChecks.map(({ id }) => id),
      STAGE_4_PRODUCTION_CHECKS.map(({ id }) => id),
    )
    || !sameValues(
      productionChecks.map(({ command }) => command),
      STAGE_4_PRODUCTION_CHECKS.map(({ command }) => command),
    )
  ) return invalidEvidence("production check coverage is incomplete or unknown");

  const databaseTargets = stringArray(
    candidate.databaseTargets,
    "database target coverage is incomplete",
  );
  if (!sameValues(databaseTargets, STAGE_4_DATABASE_TARGETS)) {
    return invalidEvidence("database target coverage is incomplete or unknown");
  }
  const browserIds = stringArray(
    candidate.browserFlowResultIds,
    "browser flow result coverage is incomplete",
  );
  if (!sameValues(browserIds, STAGE_4_BROWSER_FLOW_RESULT_IDS)) {
    return invalidEvidence("browser flow result coverage is incomplete or unknown");
  }
  const fixtureIds = stringArray(
    candidate.clientProfileFixtureIds,
    "client-profile fixture coverage is incomplete",
  );
  if (!sameValues(fixtureIds, STAGE_4_CLIENT_PROFILE_FIXTURE_IDS)) {
    return invalidEvidence("client-profile fixture coverage is incomplete or unknown");
  }
  const actualClientIds = stringArray(
    candidate.actualClientResultIds,
    "actual-client result coverage is incomplete",
  );
  if (!sameValues(actualClientIds, STAGE_4_ACTUAL_CLIENT_RESULT_IDS)) {
    return invalidEvidence("actual-client result coverage is incomplete or unknown");
  }

  const allEvidenceIds = [
    ...vitestIds,
    ...productionChecks.map(({ id }) => id),
    ...databaseTargets,
    ...browserIds,
    ...fixtureIds,
    ...actualClientIds,
  ];
  if (new Set(allEvidenceIds).size !== allEvidenceIds.length) {
    return invalidEvidence("duplicated evidence identifier");
  }
  const knownEvidence = new Set(allEvidenceIds);
  const behavioralEvidence = new Set([
    ...vitestIds,
    ...productionChecks.map(({ id }) => id),
    ...browserIds,
    ...actualClientIds,
  ]);

  if (!Array.isArray(candidate.rows)) {
    return invalidEvidence("surface rows are missing");
  }
  const rows = candidate.rows as readonly Stage4IdentityCalendarRow[];
  for (let index = 0; index < rows.length; index += 1) {
    const actual = rows[index];
    const expected = STAGE_4_IDENTITY_CALENDAR_ROWS[index];
    if (
      typeof actual !== "object"
      || actual === null
      || Array.isArray(actual)
      || expected === undefined
    ) return invalidEvidence("surface row must be a known data object");
    exactObjectKeys(
      actual,
      Object.keys(expected),
      `surface ${actual.id ?? index} row fields are incomplete or unknown`,
    );
  }
  assertStage4IdentityCalendarMatrix(rows);
  for (const entry of rows) {
    for (const evidenceIds of entry.requirementEvidenceIds) {
      if (evidenceIds.some((identifier) => !knownEvidence.has(identifier))) {
        return invalidEvidence(`surface ${entry.id} references unknown evidence`);
      }
      if (!evidenceIds.some((identifier) => behavioralEvidence.has(identifier))) {
        return invalidEvidence(
          `surface ${entry.id} requirement has no behavioral evidence`,
        );
      }
    }
  }
  for (let index = 0; index < rows.length; index += 1) {
    const actual = rows[index]!;
    const expected = STAGE_4_IDENTITY_CALENDAR_ROWS[index]!;
    if (
      !sameValues(actual.requirements, expected.requirements)
      || actual.requirementEvidenceIds.length
        !== expected.requirementEvidenceIds.length
      || actual.requirementEvidenceIds.some((identifiers, requirementIndex) => (
        !sameValues(
          identifiers,
          expected.requirementEvidenceIds[requirementIndex] ?? [],
        )
      ))
    ) {
      return invalidEvidence(
        `surface ${actual.id} requirement evidence binding changed`,
      );
    }
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      return invalidEvidence(`surface ${actual.id} row claims changed`);
    }
  }
  return input as Stage4ExpectedEvidenceManifest;
}

assertStage4IdentityCalendarMatrix(STAGE_4_IDENTITY_CALENDAR_ROWS);
assertStage4ExpectedEvidenceManifest(STAGE_4_EXPECTED_EVIDENCE_MANIFEST);
