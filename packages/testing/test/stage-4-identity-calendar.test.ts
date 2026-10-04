import { describe, expect, test } from "vitest";

import * as identityCalendarMatrix from "../src/stage-4/identity-calendar-matrix.js";
import * as testingPackage from "../src/index.js";

import {
  STAGE_4_CALENDAR_PROTOCOL_IDS,
  STAGE_4_CLIENT_PROFILE_IDS,
  STAGE_4_CREDENTIAL_AND_GRANT_IDS,
  STAGE_4_DATABASE_TARGETS,
  STAGE_4_EXPECTED_EVIDENCE_MANIFEST,
  STAGE_4_IDENTITY_CALENDAR_ROWS,
  STAGE_4_IDENTITY_CALENDAR_SURFACE_IDS,
  STAGE_4_MIGRATION_IDS,
  STAGE_4_OPERATION_BASELINE_COMMIT,
  STAGE_4_OPERATION_FAMILIES,
  STAGE_4_OPERATION_IDS,
  assertStage4ExpectedEvidenceManifest,
  assertStage4IdentityCalendarMatrix,
} from "../src/stage-4/identity-calendar-matrix.js";

type MutableManifest = {
  actualClientResultIds: string[];
  browserFlowResultIds: string[];
  clientProfileFixtureIds: string[];
  databaseTargets: string[];
  migrationIds: string[];
  operationBaselineCommit: string;
  operationIds: string[];
  productionChecks: Array<{ command: string; id: string }>;
  rows: Array<{
    id: string;
    requirementEvidenceIds: string[][];
    requirements: string[];
    scenarioIds?: string[];
    verificationCommands: string[];
  }>;
  schemaVersion: number;
  vitestCases: Array<{
    file: string;
    id: string;
    project: string;
    testName: string;
  }>;
};

function mutableManifest(): MutableManifest {
  return structuredClone(
    STAGE_4_EXPECTED_EVIDENCE_MANIFEST,
  ) as unknown as MutableManifest;
}

describe("Stage 4 identity and calendar matrix", () => {
  test("exports the immutable preliminary evidence manifest for the final verifier", () => {
    const manifest = (identityCalendarMatrix as Record<string, unknown>)[
      "STAGE_4_EXPECTED_EVIDENCE_MANIFEST"
    ] as {
      readonly operationIds?: readonly string[];
      readonly schemaVersion?: number;
    } | undefined;

    expect(manifest).toBeDefined();
    expect(manifest?.schemaVersion).toBe(1);
    expect(manifest?.operationIds).toHaveLength(93);
    expect(Object.isFrozen(manifest)).toBe(true);
    expect((testingPackage as Record<string, unknown>)[
      "STAGE_4_EXPECTED_EVIDENCE_MANIFEST"
    ]).toBe(manifest);
  });

  test("binds exact test, production, database, browser, fixture, and actual-client identifiers", () => {
    const manifest = STAGE_4_EXPECTED_EVIDENCE_MANIFEST;

    expect(manifest.vitestCases).toContainEqual({
      file: "packages/auth/test/default-credentials.integration.test.ts",
      id: "vitest:integration:packages/auth/test/default-credentials.integration.test.ts#default credentials and sessions > uses reviewed Argon2id parameters and never persists a password",
      project: "integration",
      testName: "default credentials and sessions > uses reviewed Argon2id parameters and never persists a password",
    });
    expect(manifest.productionChecks.map(({ id }) => id)).toEqual([
      "production:reference-next-optimized-build",
      "production:single-process-host",
      "production:public-origin-oauth",
      "production:caldav-booking-writes",
    ]);
    expect(manifest.databaseTargets).toEqual(STAGE_4_DATABASE_TARGETS);
    expect(manifest.browserFlowResultIds).toContain(
      "browser:M4.1-T03-OAUTH-HOST-CONSENT",
    );
    expect(manifest.clientProfileFixtureIds).toEqual([
      "client-profile-fixture:apple-calendar",
      "client-profile-fixture:thunderbird",
      "client-profile-fixture:davx5",
    ]);
    expect(manifest.actualClientResultIds).toEqual([
      "actual-client:apple-calendar:pass",
      "actual-client:thunderbird:pass",
      "actual-client:davx5:pass",
    ]);
    expect(assertStage4ExpectedEvidenceManifest(manifest)).toBe(manifest);
  });

  test("freezes the pre-Stage 5 operation and migration boundary", () => {
    expect(STAGE_4_OPERATION_IDS).toHaveLength(93);
    expect(STAGE_4_EXPECTED_EVIDENCE_MANIFEST.operationBaselineCommit).toBe(
      STAGE_4_OPERATION_BASELINE_COMMIT,
    );
    expect(STAGE_4_OPERATION_FAMILIES).toEqual([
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
    ]);
    expect(STAGE_4_MIGRATION_IDS.at(-1)).toBe(
      "0000000000017-external-identity-issuer",
    );
  });

  test("requires concrete behavioral evidence for every requirement", () => {
    for (const row of STAGE_4_EXPECTED_EVIDENCE_MANIFEST.rows) {
      expect(row.requirementEvidenceIds).toHaveLength(row.requirements.length);
      expect(row.requirementEvidenceIds.every((ids) => ids.length > 0))
        .toBe(true);
    }

    const noBehavior = mutableManifest();
    noBehavior.rows[0]!.requirementEvidenceIds[0] = ["postgres-schema"];
    expect(() => assertStage4ExpectedEvidenceManifest(noBehavior))
      .toThrow("behavioral evidence");

    const substituted = mutableManifest();
    substituted.rows[0]!.requirementEvidenceIds[0]![0] =
      STAGE_4_EXPECTED_EVIDENCE_MANIFEST.rows[0]!.requirementEvidenceIds[1]![0]!;
    expect(() => assertStage4ExpectedEvidenceManifest(substituted))
      .toThrow("requirement evidence binding");

    const missingRequirement = mutableManifest();
    missingRequirement.rows[0]!.requirementEvidenceIds.pop();
    expect(() => assertStage4ExpectedEvidenceManifest(missingRequirement))
      .toThrow("surface password-session-recovery is incomplete");

    const emptyRequirement = mutableManifest();
    emptyRequirement.rows[0]!.requirementEvidenceIds[0] = [];
    expect(() => assertStage4ExpectedEvidenceManifest(emptyRequirement))
      .toThrow("surface password-session-recovery is incomplete");
  });

  test("binds the strengthened exchange-credential migration case", () => {
    const testNames = [
      "empty-database migration matrix > applies and reverses postgres migration 15 exchange credentials",
      "empty-database migration matrix > applies and reverses mysql-database migration 15 exchange credentials",
      "empty-database migration matrix > applies and reverses mysql-prefix migration 15 exchange credentials",
      "empty-database migration matrix > applies and reverses sqlite migration 15 exchange credentials",
    ];
    const evidence = STAGE_4_EXPECTED_EVIDENCE_MANIFEST.vitestCases.filter(
      (entry) => testNames.includes(entry.testName),
    );
    const migrationRow = STAGE_4_EXPECTED_EVIDENCE_MANIFEST.rows.find(
      ({ id }) => id === "migration-16",
    );
    const secretRow = STAGE_4_EXPECTED_EVIDENCE_MANIFEST.rows.find(
      ({ id }) => id === "password-session-recovery",
    );

    expect(evidence.map(({ testName }) => testName)).toEqual(testNames);
    for (const { id } of evidence) {
      expect(migrationRow?.requirementEvidenceIds.flat()).toContain(id);
      expect(secretRow?.requirementEvidenceIds[1]).toContain(id);
    }
  });

  test("rejects missing, duplicate, and unknown evidence identifiers", () => {
    const missingFile = mutableManifest();
    missingFile.vitestCases[0]!.file = "packages/auth/test/missing.test.ts";
    expect(() => assertStage4ExpectedEvidenceManifest(missingFile))
      .toThrow("test file");

    const missingTest = mutableManifest();
    missingTest.vitestCases[0]!.testName = "";
    expect(() => assertStage4ExpectedEvidenceManifest(missingTest))
      .toThrow("test identifier");

    const duplicate = mutableManifest();
    duplicate.vitestCases[1]!.id = duplicate.vitestCases[0]!.id;
    expect(() => assertStage4ExpectedEvidenceManifest(duplicate))
      .toThrow("duplicated evidence identifier");

    const unknownProject = mutableManifest();
    unknownProject.vitestCases[0]!.project = "browser";
    expect(() => assertStage4ExpectedEvidenceManifest(unknownProject))
      .toThrow("unknown Vitest project");

    const missingDatabase = mutableManifest();
    missingDatabase.databaseTargets.pop();
    expect(() => assertStage4ExpectedEvidenceManifest(missingDatabase))
      .toThrow("database target coverage");

    const missingActualClient = mutableManifest();
    missingActualClient.actualClientResultIds.pop();
    expect(() => assertStage4ExpectedEvidenceManifest(missingActualClient))
      .toThrow("actual-client result coverage");
  });

  test("rejects unknown families, Stage 5 operations, and post-boundary migrations", () => {
    const wrongBaseline = mutableManifest();
    wrongBaseline.operationBaselineCommit = "a".repeat(40);
    expect(() => assertStage4ExpectedEvidenceManifest(wrongBaseline))
      .toThrow("operation baseline commit");

    const omittedFamily = mutableManifest();
    omittedFamily.operationIds = omittedFamily.operationIds.filter(
      (id) => !id.startsWith("applicationPassword."),
    );
    expect(() => assertStage4ExpectedEvidenceManifest(omittedFamily))
      .toThrow("operation family coverage");

    const stage5 = mutableManifest();
    stage5.operationIds.push("notification.deliver");
    expect(() => assertStage4ExpectedEvidenceManifest(stage5))
      .toThrow("Stage 5 or unknown operation identifier");

    const migration18 = mutableManifest();
    migration18.migrationIds.push("0000000000018-delivery-outbox");
    expect(() => assertStage4ExpectedEvidenceManifest(migration18))
      .toThrow("migration 18 or later");

    const wrongMigration17 = mutableManifest();
    wrongMigration17.migrationIds[16] = "0000000000017-delivery-outbox";
    expect(() => assertStage4ExpectedEvidenceManifest(wrongMigration17))
      .toThrow("migration 17");
  });

  test("rejects unexpected manifest fields and changed row claims", () => {
    const addedManifestField = mutableManifest() as MutableManifest & {
      stage5Delivery?: object;
    };
    addedManifestField.stage5Delivery = {};
    expect(() => assertStage4ExpectedEvidenceManifest(addedManifestField))
      .toThrow("manifest fields");

    const stage5Command = mutableManifest();
    stage5Command.rows[0]!.verificationCommands = ["pnpm verify:stage-5"];
    expect(() => assertStage4ExpectedEvidenceManifest(stage5Command))
      .toThrow("row claims changed");

    const unknownScenario = mutableManifest();
    unknownScenario.rows[0]!.scenarioIds = ["CX-09", "CX-10"];
    expect(() => assertStage4ExpectedEvidenceManifest(unknownScenario))
      .toThrow("row claims changed");

    const addedRowField = mutableManifest();
    (addedRowField.rows[0] as Record<string, unknown>).stage5Delivery = {};
    expect(() => assertStage4ExpectedEvidenceManifest(addedRowField))
      .toThrow("row fields");
  });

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
