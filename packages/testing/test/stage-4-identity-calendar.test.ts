import { describe, expect, test } from "vitest";

import {
  STAGE_4_CALENDAR_PROTOCOL_IDS,
  STAGE_4_CLIENT_PROFILE_IDS,
  STAGE_4_CREDENTIAL_AND_GRANT_IDS,
  STAGE_4_DATABASE_TARGETS,
  STAGE_4_IDENTITY_CALENDAR_ROWS,
  STAGE_4_IDENTITY_CALENDAR_SURFACE_IDS,
  assertStage4IdentityCalendarMatrix,
} from "../src/stage-4/identity-calendar-matrix.js";

describe("Stage 4 identity and calendar matrix", () => {
  test("keeps one closed row for every Stage 4 exit surface", () => {
    expect(STAGE_4_IDENTITY_CALENDAR_SURFACE_IDS).toEqual([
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
    ]);
    expect(assertStage4IdentityCalendarMatrix(
      STAGE_4_IDENTITY_CALENDAR_ROWS,
    )).toBe(STAGE_4_IDENTITY_CALENDAR_ROWS);
  });

  test("covers every credential, grant, and calendar protocol exactly once", () => {
    expect(STAGE_4_CREDENTIAL_AND_GRANT_IDS).toEqual([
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
    ]);
    expect(STAGE_4_CALENDAR_PROTOCOL_IDS).toEqual([
      "icalendar-single-booking",
      "icalendar-finite-series",
      "caldav-discovery",
      "caldav-create-update-delete",
      "caldav-query-multiget-sync",
      "caldav-etag-failure",
      "caldav-booking-operation-equivalence",
    ]);
  });

  test("requires all client profiles and database namespace targets", () => {
    expect(STAGE_4_CLIENT_PROFILE_IDS).toEqual([
      "apple-calendar",
      "thunderbird",
      "davx5",
    ]);
    expect(STAGE_4_DATABASE_TARGETS).toEqual([
      "postgres-schema",
      "mysql-database",
      "mysql-prefix",
      "sqlite-prefix",
    ]);
  });

  test("rejects duplicate and missing evidence classifications", () => {
    const duplicated = STAGE_4_IDENTITY_CALENDAR_ROWS.map((entry) => (
      entry.id === "oauth-oidc-grants"
        ? {
            ...entry,
            credentialAndGrantIds: [
              ...(entry.credentialAndGrantIds ?? []),
              "password-session" as const,
            ],
          }
        : entry
    ));
    expect(() => assertStage4IdentityCalendarMatrix(duplicated))
      .toThrow("credential and grant coverage is incomplete");

    const missingDatabase = STAGE_4_IDENTITY_CALENDAR_ROWS.map((entry) => (
      entry.id === "migration-16"
        ? { ...entry, databaseTargets: ["sqlite-prefix" as const] }
        : entry
    ));
    expect(() => assertStage4IdentityCalendarMatrix(missingDatabase))
      .toThrow("database target coverage is incomplete");
  });
});
