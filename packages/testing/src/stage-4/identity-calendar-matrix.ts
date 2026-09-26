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

export interface Stage4IdentityCalendarRow {
  readonly id: Stage4IdentityCalendarSurfaceId;
  readonly requirements: readonly string[];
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
      "an empty database reaches the exact migration 16 history and object set",
      "reversing migrations 13 through 16 preserves the complete Stage 3 and host state",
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

assertStage4IdentityCalendarMatrix(STAGE_4_IDENTITY_CALENDAR_ROWS);
