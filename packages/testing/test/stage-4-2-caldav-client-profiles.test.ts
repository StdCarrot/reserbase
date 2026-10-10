import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { describe, expect, test } from "vitest";

import * as testingPackage from "../src/index.js";

interface LoadedRequest {
  readonly body: string | null;
  readonly bodyIncludes: readonly string[];
  readonly id: string;
  readonly method: string;
  readonly operation: string;
  readonly path: string;
  readonly requestDigest: string;
  readonly responseHeaders: readonly { name: string; pattern: string }[];
  readonly stateAssertion: string;
  readonly status: number;
}

interface LoadedProfile {
  readonly profileDigest: string;
  readonly profileId: string;
  readonly requestBodyDigest: string;
  readonly requests: readonly LoadedRequest[];
  readonly resultId: string;
}

interface ProfileInput {
  readonly manifest: unknown;
  readonly requestBodies: Readonly<Record<string, unknown>>;
}

interface ObservedState {
  readonly booking: null | {
    readonly endAt: string;
    readonly partySize: number;
    readonly serviceOfferingId: string;
    readonly startAt: string;
    readonly status: string;
  };
  readonly calendarObject: null | {
    readonly content: string;
    readonly etag: string;
    readonly sequence: number;
    readonly uid: string;
  };
  readonly syncChanges: readonly {
    readonly deleted: boolean;
    readonly etag: string | null;
    readonly sequence: number;
  }[];
}

interface RequestEvidence {
  readonly id: string;
  readonly method: string;
  readonly operation: string;
  readonly path: string;
  readonly requestDigest: string;
  readonly response: {
    readonly body: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly status: number;
  };
  readonly state: ObservedState;
}

interface ProfileResultEvidence {
  readonly applicationPassword: {
    readonly applicationPasswordId: string;
    readonly scopes: readonly string[];
    readonly secretFingerprint: string;
  };
  readonly cleanup: {
    readonly hostClosed: boolean;
    readonly temporaryDirectoryRemoved: boolean;
  };
  readonly createEtag: string;
  readonly finalState: ObservedState & { readonly stableUid: string };
  readonly profileDigest: string;
  readonly profileId: string;
  readonly requests: readonly RequestEvidence[];
  readonly resultId: string;
  readonly syncTokens: readonly string[];
  readonly traceDigest: string;
  readonly updateEtag: string;
}

interface ProfileEvidence {
  readonly profileResults: readonly ProfileResultEvidence[];
  readonly schemaVersion: number;
  readonly sourceCommit: string;
}

interface ClientProfileApi {
  readonly STAGE_4_2_CALDAV_CLIENT_PROFILE_IDS: readonly string[];
  readonly STAGE_4_2_CALDAV_CLIENT_PROFILE_DIGESTS: Readonly<Record<string, string>>;
  readonly STAGE_4_2_CALDAV_CLIENT_RESULT_IDS: readonly string[];
  assertStage42CalDavClientProfiles(input: ProfileInput): readonly LoadedProfile[];
  assertStage42CalDavProfileEvidence(
    input: unknown,
    options: {
      readonly expectedCommit: string;
      readonly profiles: readonly LoadedProfile[];
    },
  ): ProfileEvidence;
  digestStage42CalDavTrace(requests: readonly RequestEvidence[]): string;
}

const api = testingPackage as unknown as ClientProfileApi;
const fixtureRoot = resolve(
  import.meta.dirname,
  "../../caldav/test/fixtures/client-profiles",
);
const stableUid = "profile-booking@example.invalid";
const createEtag = `"${"a".repeat(43)}"`;
const updateEtag = `"${"b".repeat(43)}"`;
const requestIds = [
  "root-discovery",
  "principal-lookup",
  "calendar-home",
  "collection-list",
  "object-create",
  "calendar-query",
  "calendar-multiget",
  "initial-sync",
  "stale-conditional-update",
  "conditional-update",
  "update-sync",
  "conditional-delete",
  "deletion-sync",
] as const;

async function profileInput(): Promise<ProfileInput> {
  const manifest = JSON.parse(await readFile(
    resolve(fixtureRoot, "manifest.json"),
    "utf8",
  )) as unknown;
  const requestBodies = Object.fromEntries(await Promise.all([
    "apple-calendar",
    "thunderbird",
    "davx5",
  ].map(async (profileId) => [
    profileId,
    JSON.parse(await readFile(
      resolve(fixtureRoot, profileId, "request-bodies.json"),
      "utf8",
    )) as unknown,
  ])));
  return { manifest, requestBodies };
}

function mutableInput(input: ProfileInput) {
  return structuredClone(input) as {
    manifest: { profiles: Array<Record<string, unknown>> };
    requestBodies: Record<string, Record<string, unknown>>;
  };
}

function responseHeaders(request: LoadedRequest) {
  return Object.fromEntries(request.responseHeaders.map(({ name }) => {
    if (name === "content-type") return [name, "application/xml; charset=utf-8"];
    if (name === "dav") return [name, "1, 3, calendar-access, sync-collection"];
    if (name === "location") return [name, "{{origin}}{{objectHref}}"];
    if (name === "etag") {
      return [name, request.operation === "update" ? updateEtag : createEtag];
    }
    throw new Error(`Unhandled response header fixture: ${name}`);
  }));
}

function stateFor(profile: LoadedProfile, operation: string): ObservedState {
  if (["discovery", "principal", "home", "list"].includes(operation)) {
    return { booking: null, calendarObject: null, syncChanges: [] };
  }
  const updated = ["update", "sync-update", "delete", "sync-delete"]
    .includes(operation);
  const deleted = ["delete", "sync-delete"].includes(operation);
  const objectBody = profile.requests.find(({ operation: candidate }) => (
    candidate === (updated ? "update" : "create")
  ))?.body;
  if (objectBody === null || objectBody === undefined) {
    throw new Error("Calendar object fixture body is missing.");
  }
  const booking = {
    endAt: updated
      ? "2026-08-01T12:00:00.000Z"
      : "2026-08-01T10:00:00.000Z",
    partySize: 1,
    serviceOfferingId: "offering-1",
    startAt: updated
      ? "2026-08-01T11:00:00.000Z"
      : "2026-08-01T09:00:00.000Z",
    status: deleted ? "CANCELLED" : "CONFIRMED",
  };
  const syncChanges = [
    { deleted: false, etag: createEtag, sequence: 1 },
    ...(updated
      ? [{ deleted: false, etag: updateEtag, sequence: 2 }]
      : []),
    ...(deleted
      ? [{ deleted: true, etag: null, sequence: 3 }]
      : []),
  ];
  return {
    booking,
    calendarObject: deleted ? null : {
      content: objectBody,
      etag: updated ? updateEtag : createEtag,
      sequence: updated ? 1 : 0,
      uid: stableUid,
    },
    syncChanges,
  };
}

function validEvidence(
  profiles: readonly LoadedProfile[],
  sourceCommit = "a".repeat(40),
): ProfileEvidence {
  const profileResults = profiles.map((profile, index) => {
    const requests = profile.requests.map((request) => ({
      id: request.id,
      method: request.method,
      operation: request.operation,
      path: request.path,
      requestDigest: request.requestDigest,
      response: {
        body: request.bodyIncludes.join("\n"),
        headers: responseHeaders(request),
        status: request.status,
      },
      state: stateFor(profile, request.operation),
    }));
    return {
      applicationPassword: {
        applicationPasswordId:
          `00000000-0000-4000-8000-00000000000${String(index + 1)}`,
        scopes: ["calendar:read", "calendar:write"],
        secretFingerprint: String(index + 10).repeat(64).slice(0, 64),
      },
      cleanup: { hostClosed: true, temporaryDirectoryRemoved: true },
      createEtag,
      finalState: {
        ...stateFor(profile, "sync-delete"),
        stableUid,
      },
      profileDigest: profile.profileDigest,
      profileId: profile.profileId,
      requests,
      resultId: profile.resultId,
      syncTokens: [
        "urn:reserbase:sync:1",
        "urn:reserbase:sync:2",
        "urn:reserbase:sync:3",
      ],
      traceDigest: api.digestStage42CalDavTrace(requests),
      updateEtag,
    };
  });
  return { profileResults, schemaVersion: 1, sourceCommit };
}

function validationOptions(profiles: readonly LoadedProfile[]) {
  return { expectedCommit: "a".repeat(40), profiles };
}

describe("Stage 4.2 hermetic CalDAV client profiles", () => {
  test("pins the three reviewed fixtures and their exact profile digests", async () => {
    expect(api.STAGE_4_2_CALDAV_CLIENT_PROFILE_IDS).toEqual([
      "apple-calendar",
      "thunderbird",
      "davx5",
    ]);
    expect(api.STAGE_4_2_CALDAV_CLIENT_PROFILE_DIGESTS).toEqual({
      "apple-calendar": "b47d1f8f46da13cd5627dd3943a04960b17cf3f4b7f01d23d057e2b580b1a2cc",
      thunderbird: "71b534995a78281643c091d1c880e27641bf586cb4739be0214bca46cee11d77",
      davx5: "bc3068670ddc121deeaf45dbb4c6f378ebaf83aefeda67a1786fc3149676e9a5",
    });
    expect(api.STAGE_4_2_CALDAV_CLIENT_RESULT_IDS).toEqual([
      "caldav-profile:apple-calendar:pass",
      "caldav-profile:thunderbird:pass",
      "caldav-profile:davx5:pass",
    ]);

    const profiles = api.assertStage42CalDavClientProfiles(await profileInput());
    expect(profiles.map(({ profileId, requests }) => ({
      profileId,
      requestIds: requests.map(({ id }) => id),
    }))).toEqual(api.STAGE_4_2_CALDAV_CLIENT_PROFILE_IDS.map((profileId) => ({
      profileId,
      requestIds,
    })));
    expect(new Set(profiles.map(({ requestBodyDigest }) => requestBodyDigest)).size)
      .toBe(3);
    expect(profiles.every(({ requests }) => requests.every((request) => (
      /^[a-f0-9]{64}$/u.test(request.requestDigest)
      && (
        request.path === "{{basePath}}"
        || (request.path.startsWith("{{") && request.path.endsWith("}}"))
      )
    )))).toBe(true);
  });

  test("rejects missing, duplicate, reordered, or altered profiles", async () => {
    const original = await profileInput();

    const missing = mutableInput(original);
    missing.manifest.profiles.pop();
    expect(() => api.assertStage42CalDavClientProfiles(missing))
      .toThrow(/profile|coverage/iu);

    const duplicate = mutableInput(original);
    duplicate.manifest.profiles[1] = structuredClone(
      duplicate.manifest.profiles[0]!,
    );
    expect(() => api.assertStage42CalDavClientProfiles(duplicate))
      .toThrow(/duplicate|profile/iu);

    const reordered = mutableInput(original);
    reordered.manifest.profiles.reverse();
    expect(() => api.assertStage42CalDavClientProfiles(reordered))
      .toThrow(/profile|order/iu);

    const altered = mutableInput(original);
    altered.manifest.profiles[2]!.clientName = "Altered DAVx5";
    expect(() => api.assertStage42CalDavClientProfiles(altered))
      .toThrow(/profile|digest/iu);
  });

  test("rejects missing, duplicate, reordered, or altered reviewed requests", async () => {
    const original = await profileInput();
    const missing = mutableInput(original);
    (missing.manifest.profiles[0]!.requests as unknown[]).pop();
    expect(() => api.assertStage42CalDavClientProfiles(missing))
      .toThrow(/request|missing|coverage|digest/iu);

    const duplicate = mutableInput(original);
    const duplicateRequests = duplicate.manifest.profiles[0]!.requests as unknown[];
    duplicateRequests[1] = structuredClone(duplicateRequests[0]);
    expect(() => api.assertStage42CalDavClientProfiles(duplicate))
      .toThrow(/duplicate|request|digest/iu);

    const reordered = mutableInput(original);
    const reorderedRequests = reordered.manifest.profiles[1]!.requests as unknown[];
    [reorderedRequests[0], reorderedRequests[1]] = [
      reorderedRequests[1],
      reorderedRequests[0],
    ];
    expect(() => api.assertStage42CalDavClientProfiles(reordered))
      .toThrow(/order|request|digest/iu);

    const changedBody = mutableInput(original);
    changedBody.requestBodies.davx5!.query = "<changed/>";
    expect(() => api.assertStage42CalDavClientProfiles(changedBody))
      .toThrow(/profile|body|digest/iu);
  });

  test("revalidates observed response status, headers, bodies, and trace digest", async () => {
    const profiles = api.assertStage42CalDavClientProfiles(await profileInput());
    const valid = validEvidence(profiles);
    expect(api.assertStage42CalDavProfileEvidence(
      valid,
      validationOptions(profiles),
    )).toEqual(valid);

    const wrongStatus = structuredClone(valid);
    wrongStatus.profileResults[0]!.requests[0]!.response.status = 200;
    expect(() => api.assertStage42CalDavProfileEvidence(
      wrongStatus,
      validationOptions(profiles),
    )).toThrow(/response|status/iu);

    const wrongHeader = structuredClone(valid);
    wrongHeader.profileResults[0]!.requests[0]!.response.headers["content-type"] =
      "text/plain";
    expect(() => api.assertStage42CalDavProfileEvidence(
      wrongHeader,
      validationOptions(profiles),
    )).toThrow(/response|header|content-type/iu);

    const wrongBody = structuredClone(valid);
    wrongBody.profileResults[1]!.requests[5]!.response.body = "<empty/>";
    expect(() => api.assertStage42CalDavProfileEvidence(
      wrongBody,
      validationOptions(profiles),
    )).toThrow(/response|body/iu);

    const forged = structuredClone(valid) as unknown as {
      profileResults: Array<{ requests: Array<Record<string, unknown>> }>;
    };
    forged.profileResults[0]!.requests[0]!.responseAssertionsPassed = true;
    expect(() => api.assertStage42CalDavProfileEvidence(
      forged,
      validationOptions(profiles),
    )).toThrow(/fields|observed|response/iu);

    const changedTraceDigest = structuredClone(valid);
    changedTraceDigest.profileResults[2]!.traceDigest = "f".repeat(64);
    expect(() => api.assertStage42CalDavProfileEvidence(
      changedTraceDigest,
      validationOptions(profiles),
    )).toThrow(/trace digest/iu);
  });

  test("rejects omitted, duplicate, reordered, or altered profile results", async () => {
    const profiles = api.assertStage42CalDavClientProfiles(await profileInput());
    const valid = validEvidence(profiles);
    const options = validationOptions(profiles);

    const omitted = structuredClone(valid);
    omitted.profileResults.pop();
    expect(() => api.assertStage42CalDavProfileEvidence(omitted, options))
      .toThrow(/profile result|coverage/iu);

    const duplicate = structuredClone(valid);
    duplicate.profileResults[1] = structuredClone(duplicate.profileResults[0]!);
    expect(() => api.assertStage42CalDavProfileEvidence(duplicate, options))
      .toThrow(/profile result|duplicate|identifier|order/iu);

    const reordered = structuredClone(valid);
    reordered.profileResults.reverse();
    expect(() => api.assertStage42CalDavProfileEvidence(reordered, options))
      .toThrow(/profile result|identifier|order/iu);

    const altered = structuredClone(valid);
    altered.profileResults[2]!.profileDigest = "f".repeat(64);
    expect(() => api.assertStage42CalDavProfileEvidence(altered, options))
      .toThrow(/profile digest/iu);
  });

  test("binds strong created, stale, updated, deleted, and final state", async () => {
    const profiles = api.assertStage42CalDavClientProfiles(await profileInput());
    const valid = validEvidence(profiles);
    const options = validationOptions(profiles);

    const staleMutated = structuredClone(valid);
    staleMutated.profileResults[0]!.requests[8]!.state.calendarObject!.sequence = 1;
    expect(() => api.assertStage42CalDavProfileEvidence(staleMutated, options))
      .toThrow(/stale|state|sequence|calendar object/iu);

    const updateNoOp = structuredClone(valid);
    updateNoOp.profileResults[0]!.requests[9]!.state = structuredClone(
      updateNoOp.profileResults[0]!.requests[4]!.state,
    );
    expect(() => api.assertStage42CalDavProfileEvidence(updateNoOp, options))
      .toThrow(/updated|state|sequence|time|ETag/iu);

    const wrongTime = structuredClone(valid);
    wrongTime.profileResults[1]!.requests[4]!.state.booking!.startAt =
      "2026-08-01T10:00:00.000Z";
    expect(() => api.assertStage42CalDavProfileEvidence(wrongTime, options))
      .toThrow(/state|start|time/iu);

    const wrongContent = structuredClone(valid);
    wrongContent.profileResults[2]!.requests[9]!.state.calendarObject!.content =
      "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n";
    expect(() => api.assertStage42CalDavProfileEvidence(wrongContent, options))
      .toThrow(/state|content|calendar object/iu);

    const wrongFinal = structuredClone(valid);
    wrongFinal.profileResults[0]!.finalState.syncChanges[2]!.sequence = 2;
    expect(() => api.assertStage42CalDavProfileEvidence(wrongFinal, options))
      .toThrow(/final state|sync|sequence|tombstone/iu);
  });

  test("binds distinct issued credential IDs, exact scopes, and secret fingerprints", async () => {
    const profiles = api.assertStage42CalDavClientProfiles(await profileInput());
    const valid = validEvidence(profiles);
    const options = validationOptions(profiles);

    const duplicateId = structuredClone(valid);
    duplicateId.profileResults[1]!.applicationPassword.applicationPasswordId =
      duplicateId.profileResults[0]!.applicationPassword.applicationPasswordId;
    expect(() => api.assertStage42CalDavProfileEvidence(duplicateId, options))
      .toThrow(/application password|identifier|duplicate/iu);

    const wrongScopes = structuredClone(valid);
    wrongScopes.profileResults[0]!.applicationPassword.scopes.pop();
    expect(() => api.assertStage42CalDavProfileEvidence(wrongScopes, options))
      .toThrow(/application password|scope/iu);

    const duplicateFingerprint = structuredClone(valid);
    duplicateFingerprint.profileResults[2]!.applicationPassword.secretFingerprint =
      duplicateFingerprint.profileResults[0]!.applicationPassword.secretFingerprint;
    expect(() => api.assertStage42CalDavProfileEvidence(
      duplicateFingerprint,
      options,
    )).toThrow(/application password|fingerprint|duplicate/iu);

    const rawSecret = structuredClone(valid) as unknown as {
      profileResults: Array<{ applicationPassword: Record<string, unknown> }>;
    };
    rawSecret.profileResults[0]!.applicationPassword.secret = "rb_cal_secret";
    expect(() => api.assertStage42CalDavProfileEvidence(rawSecret, options))
      .toThrow(/application password|fields|secret/iu);
  });

  test("rejects cleanup, ETag, sync-token, and source-commit drift", async () => {
    const profiles = api.assertStage42CalDavClientProfiles(await profileInput());
    const valid = validEvidence(profiles);
    const options = validationOptions(profiles);

    const unchangedEtag = structuredClone(valid);
    unchangedEtag.profileResults[0]!.updateEtag = createEtag;
    expect(() => api.assertStage42CalDavProfileEvidence(unchangedEtag, options))
      .toThrow(/ETag|change/iu);

    const incompleteSyncTokens = structuredClone(valid);
    incompleteSyncTokens.profileResults[1]!.syncTokens.pop();
    expect(() => api.assertStage42CalDavProfileEvidence(
      incompleteSyncTokens,
      options,
    )).toThrow(/sync token/iu);

    const cleanupFailure = structuredClone(valid);
    cleanupFailure.profileResults[0]!.cleanup.temporaryDirectoryRemoved = false;
    expect(() => api.assertStage42CalDavProfileEvidence(cleanupFailure, options))
      .toThrow(/cleanup|temporary/iu);

    expect(() => api.assertStage42CalDavProfileEvidence(valid, {
      expectedCommit: "b".repeat(40),
      profiles,
    })).toThrow(/commit/iu);
  });
});
