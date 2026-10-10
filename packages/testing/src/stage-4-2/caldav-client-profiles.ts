import { createHash } from "node:crypto";

export const STAGE_4_2_CALDAV_CLIENT_PROFILE_IDS = Object.freeze([
  "apple-calendar",
  "thunderbird",
  "davx5",
] as const);

export type Stage42CalDavClientProfileId =
  typeof STAGE_4_2_CALDAV_CLIENT_PROFILE_IDS[number];

export const STAGE_4_2_CALDAV_CLIENT_PROFILE_DIGESTS = Object.freeze({
  "apple-calendar": "b47d1f8f46da13cd5627dd3943a04960b17cf3f4b7f01d23d057e2b580b1a2cc",
  thunderbird: "71b534995a78281643c091d1c880e27641bf586cb4739be0214bca46cee11d77",
  davx5: "bc3068670ddc121deeaf45dbb4c6f378ebaf83aefeda67a1786fc3149676e9a5",
} as const satisfies Readonly<Record<Stage42CalDavClientProfileId, string>>);

export const STAGE_4_2_CALDAV_CLIENT_RESULT_IDS = Object.freeze(
  STAGE_4_2_CALDAV_CLIENT_PROFILE_IDS.map(
    (profileId) => `caldav-profile:${profileId}:pass` as const,
  ),
);

const expectedRequests = Object.freeze([
  Object.freeze({
    id: "root-discovery",
    method: "PROPFIND",
    operation: "discovery",
    path: "{{basePath}}",
    stateAssertion: "unchanged",
    status: 207,
  }),
  Object.freeze({
    id: "principal-lookup",
    method: "PROPFIND",
    operation: "principal",
    path: "{{principalHref}}",
    stateAssertion: "unchanged",
    status: 207,
  }),
  Object.freeze({
    id: "calendar-home",
    method: "PROPFIND",
    operation: "home",
    path: "{{homeHref}}",
    stateAssertion: "unchanged",
    status: 207,
  }),
  Object.freeze({
    id: "collection-list",
    method: "PROPFIND",
    operation: "list",
    path: "{{collectionHref}}",
    stateAssertion: "unchanged",
    status: 207,
  }),
  Object.freeze({
    id: "object-create",
    method: "PUT",
    operation: "create",
    path: "{{objectHref}}",
    stateAssertion: "created",
    status: 201,
  }),
  Object.freeze({
    id: "calendar-query",
    method: "REPORT",
    operation: "query",
    path: "{{collectionHref}}",
    stateAssertion: "created",
    status: 207,
  }),
  Object.freeze({
    id: "calendar-multiget",
    method: "REPORT",
    operation: "multiget",
    path: "{{collectionHref}}",
    stateAssertion: "created",
    status: 207,
  }),
  Object.freeze({
    id: "initial-sync",
    method: "REPORT",
    operation: "sync-initial",
    path: "{{collectionHref}}",
    stateAssertion: "created",
    status: 207,
  }),
  Object.freeze({
    id: "stale-conditional-update",
    method: "PUT",
    operation: "update-stale",
    path: "{{objectHref}}",
    stateAssertion: "created",
    status: 412,
  }),
  Object.freeze({
    id: "conditional-update",
    method: "PUT",
    operation: "update",
    path: "{{objectHref}}",
    stateAssertion: "updated",
    status: 204,
  }),
  Object.freeze({
    id: "update-sync",
    method: "REPORT",
    operation: "sync-update",
    path: "{{collectionHref}}",
    stateAssertion: "updated",
    status: 207,
  }),
  Object.freeze({
    id: "conditional-delete",
    method: "DELETE",
    operation: "delete",
    path: "{{objectHref}}",
    stateAssertion: "cancelled",
    status: 204,
  }),
  Object.freeze({
    id: "deletion-sync",
    method: "REPORT",
    operation: "sync-delete",
    path: "{{collectionHref}}",
    stateAssertion: "deleted-with-tombstone",
    status: 207,
  }),
] as const);

export type Stage42CalDavStateAssertion =
  typeof expectedRequests[number]["stateAssertion"];

export interface Stage42CalDavResponseHeaderAssertion {
  readonly name: string;
  readonly pattern: string;
}

export interface Stage42CalDavResolvedRequest {
  readonly body: string | null;
  readonly bodyIncludes: readonly string[];
  readonly headers: Readonly<Record<string, string>>;
  readonly id: string;
  readonly method: string;
  readonly operation: string;
  readonly path: string;
  readonly requestDigest: string;
  readonly responseHeaders: readonly Stage42CalDavResponseHeaderAssertion[];
  readonly stateAssertion: Stage42CalDavStateAssertion;
  readonly status: number;
}

export interface Stage42CalDavClientProfile {
  readonly clientName: string;
  readonly profileDigest: string;
  readonly profileId: Stage42CalDavClientProfileId;
  readonly requestBodyDigest: string;
  readonly requests: readonly Stage42CalDavResolvedRequest[];
  readonly resultId: typeof STAGE_4_2_CALDAV_CLIENT_RESULT_IDS[number];
}

export interface Stage42CalDavBookingState {
  readonly endAt: string;
  readonly partySize: number;
  readonly serviceOfferingId: string;
  readonly startAt: string;
  readonly status: string;
}

export interface Stage42CalDavCalendarObjectState {
  readonly content: string;
  readonly etag: string;
  readonly sequence: number;
  readonly uid: string;
}

export interface Stage42CalDavSyncChangeState {
  readonly deleted: boolean;
  readonly etag: string | null;
  readonly sequence: number;
}

export interface Stage42CalDavObservedState {
  readonly booking: Stage42CalDavBookingState | null;
  readonly calendarObject: Stage42CalDavCalendarObjectState | null;
  readonly syncChanges: readonly Stage42CalDavSyncChangeState[];
}

export interface Stage42CalDavObservedResponse {
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly status: number;
}

export interface Stage42CalDavRequestEvidence {
  readonly id: string;
  readonly method: string;
  readonly operation: string;
  readonly path: string;
  readonly requestDigest: string;
  readonly response: Stage42CalDavObservedResponse;
  readonly state: Stage42CalDavObservedState;
}

export interface Stage42CalDavApplicationPasswordEvidence {
  readonly applicationPasswordId: string;
  readonly scopes: readonly ["calendar:read", "calendar:write"];
  readonly secretFingerprint: string;
}

export interface Stage42CalDavProfileResultEvidence {
  readonly applicationPassword: Stage42CalDavApplicationPasswordEvidence;
  readonly cleanup: {
    readonly hostClosed: true;
    readonly temporaryDirectoryRemoved: true;
  };
  readonly createEtag: string;
  readonly finalState: Stage42CalDavObservedState & {
    readonly stableUid: "profile-booking@example.invalid";
  };
  readonly profileDigest: string;
  readonly profileId: Stage42CalDavClientProfileId;
  readonly requests: readonly Stage42CalDavRequestEvidence[];
  readonly resultId: typeof STAGE_4_2_CALDAV_CLIENT_RESULT_IDS[number];
  readonly syncTokens: readonly [string, string, string];
  readonly traceDigest: string;
  readonly updateEtag: string;
}

export interface Stage42CalDavProfileEvidence {
  readonly profileResults: readonly Stage42CalDavProfileResultEvidence[];
  readonly schemaVersion: 1;
  readonly sourceCommit: string;
}

function invalid(detail: string): never {
  throw new TypeError(`Stage 4.2 CalDAV client profiles are invalid: ${detail}`);
}

function record(value: unknown, detail: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return invalid(detail);
  }
  return value as Record<string, unknown>;
}

function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
  detail: string,
) {
  const actual = Object.keys(value).sort();
  const target = [...expected].sort();
  if (
    actual.length !== target.length
    || actual.some((key, index) => key !== target[index])
  ) invalid(detail);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? "null" : encoded;
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  const input = value as Record<string, unknown>;
  return `{${Object.keys(input).sort().map((key) => (
    `${JSON.stringify(key)}:${canonicalJson(input[key])}`
  )).join(",")}}`;
}

function sha256(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export function digestStage42CalDavTrace(
  requests: readonly Stage42CalDavRequestEvidence[],
): string {
  return sha256(requests);
}

function strings(value: unknown, detail: string): readonly string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    return invalid(detail);
  }
  return Object.freeze([...value]);
}

function responseHeaders(
  value: unknown,
): readonly Stage42CalDavResponseHeaderAssertion[] {
  if (!Array.isArray(value)) return invalid("response header assertions are missing");
  return Object.freeze(value.map((entry) => {
    const header = record(entry, "response header assertion is invalid");
    exactKeys(header, ["name", "pattern"], "response header assertion fields changed");
    if (typeof header.name !== "string" || typeof header.pattern !== "string") {
      return invalid("response header assertion is invalid");
    }
    return Object.freeze({ name: header.name, pattern: header.pattern });
  }));
}

function profileId(value: unknown): Stage42CalDavClientProfileId {
  if (!STAGE_4_2_CALDAV_CLIENT_PROFILE_IDS.includes(
    value as Stage42CalDavClientProfileId,
  )) return invalid("profile identifier is missing or unknown");
  return value as Stage42CalDavClientProfileId;
}

function resolveRequest(
  input: unknown,
  bodies: Record<string, unknown>,
  profile: Stage42CalDavClientProfileId,
  index: number,
): Stage42CalDavResolvedRequest {
  const request = record(input, "request entry is invalid");
  const expected = expectedRequests[index];
  if (expected === undefined) return invalid("request coverage contains an extra entry");
  if (request.id !== expected.id) {
    return invalid(`request order changed at ${expected.id}`);
  }
  if (
    request.method !== expected.method
    || request.operation !== expected.operation
    || request.path !== expected.path
  ) return invalid(`request tuple changed at ${expected.id}`);
  const headers = record(request.headers, `request headers are invalid at ${expected.id}`);
  if (
    headers.authorization !== "Basic {{credential}}"
    || typeof headers["user-agent"] !== "string"
    || headers["user-agent"].length === 0
  ) return invalid(`request authentication headers changed at ${expected.id}`);
  if (
    headers.depth !== undefined
    && !["0", "1"].includes(String(headers.depth))
  ) return invalid(`request depth header changed at ${expected.id}`);
  if (
    expected.operation === "create"
    && headers["if-none-match"] !== "*"
  ) return invalid("create request precondition changed");
  if (
    ["update", "update-stale", "delete"].includes(expected.operation)
    && typeof headers["if-match"] !== "string"
  ) return invalid(`conditional request precondition changed at ${expected.id}`);
  const hasBody = expected.method !== "DELETE";
  if (
    hasBody
    && (
      request.bodyFile !== `${profile}/request-bodies.json`
      || typeof request.bodyKey !== "string"
      || typeof bodies[request.bodyKey] !== "string"
    )
  ) return invalid(`request body binding changed at ${expected.id}`);
  if (!hasBody && ("bodyFile" in request || "bodyKey" in request)) {
    return invalid("delete request unexpectedly binds a body");
  }
  const expectedResponse = record(
    request.expected,
    `response assertions are invalid at ${expected.id}`,
  );
  exactKeys(
    expectedResponse,
    ["bodyIncludes", "headers", "status"],
    `response assertion fields changed at ${expected.id}`,
  );
  if (expectedResponse.status !== expected.status) {
    return invalid(`expected status changed at ${expected.id}`);
  }
  const body = hasBody ? String(bodies[String(request.bodyKey)]) : null;
  const normalizedHeaders = Object.freeze(Object.fromEntries(
    Object.entries(headers).map(([name, value]) => {
      if (typeof value !== "string") {
        return invalid(`request header value changed at ${expected.id}`);
      }
      return [name, value];
    }),
  ));
  const bodyIncludes = strings(
    expectedResponse.bodyIncludes,
    `response body assertions are invalid at ${expected.id}`,
  );
  const headerAssertions = responseHeaders(expectedResponse.headers);
  return Object.freeze({
    body,
    bodyIncludes,
    headers: normalizedHeaders,
    id: expected.id,
    method: expected.method,
    operation: expected.operation,
    path: expected.path,
    requestDigest: sha256({
      body,
      headers: normalizedHeaders,
      method: expected.method,
      path: expected.path,
    }),
    responseHeaders: headerAssertions,
    stateAssertion: expected.stateAssertion,
    status: expected.status,
  });
}

export function assertStage42CalDavClientProfiles(input: unknown):
readonly Stage42CalDavClientProfile[] {
  const root = record(input, "profile input must be a data object");
  exactKeys(root, ["manifest", "requestBodies"], "profile input fields changed");
  const manifest = record(root.manifest, "reviewed manifest is invalid");
  const bodiesByProfile = record(root.requestBodies, "request body inputs are invalid");
  if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.profiles)) {
    return invalid("reviewed manifest schema is invalid");
  }
  if (manifest.profiles.length !== STAGE_4_2_CALDAV_CLIENT_PROFILE_IDS.length) {
    return invalid("profile coverage is incomplete");
  }
  exactKeys(
    bodiesByProfile,
    STAGE_4_2_CALDAV_CLIENT_PROFILE_IDS,
    "request body profile coverage changed",
  );
  const seen = new Set<string>();
  const profiles = manifest.profiles.map((entry, index) => {
    const rawProfile = record(entry, "reviewed profile is invalid");
    const id = profileId(rawProfile.profileId);
    if (seen.has(id)) return invalid("duplicate profile identifier is present");
    seen.add(id);
    if (id !== STAGE_4_2_CALDAV_CLIENT_PROFILE_IDS[index]) {
      return invalid("profile order changed");
    }
    if (typeof rawProfile.clientName !== "string") {
      return invalid(`client name is invalid for ${id}`);
    }
    const bodies = record(bodiesByProfile[id], `request bodies are invalid for ${id}`);
    if (!Array.isArray(rawProfile.requests)) {
      return invalid(`requests are missing for ${id}`);
    }
    if (rawProfile.requests.length !== expectedRequests.length) {
      return invalid(`request coverage is incomplete for ${id}`);
    }
    const requestIds = rawProfile.requests.map((request) => (
      record(request, "request entry is invalid").id
    ));
    if (new Set(requestIds).size !== requestIds.length) {
      return invalid(`duplicate request identifier is present for ${id}`);
    }
    const digest = sha256({ profile: rawProfile, requestBodies: bodies });
    if (digest !== STAGE_4_2_CALDAV_CLIENT_PROFILE_DIGESTS[id]) {
      return invalid(`profile digest changed for ${id}`);
    }
    const requests = Object.freeze(rawProfile.requests.map((request, requestIndex) => (
      resolveRequest(request, bodies, id, requestIndex)
    )));
    return Object.freeze({
      clientName: rawProfile.clientName,
      profileDigest: digest,
      profileId: id,
      requestBodyDigest: sha256(bodies),
      requests,
      resultId: STAGE_4_2_CALDAV_CLIENT_RESULT_IDS[index]!,
    });
  });
  const nonUserAgentDigests = profiles.map(({ requests }) => sha256(
    requests.map(({ body, headers, method, path }) => ({
      body,
      headers: Object.fromEntries(
        Object.entries(headers).filter(([name]) => name !== "user-agent"),
      ),
      method,
      path,
    })),
  ));
  if (new Set(nonUserAgentDigests).size !== profiles.length) {
    return invalid("named profiles differ only by User-Agent text");
  }
  return Object.freeze(profiles);
}

function assertEtag(value: unknown, detail: string): string {
  if (typeof value !== "string" || !/^"[A-Za-z0-9_-]{43}"$/u.test(value)) {
    return invalid(detail);
  }
  return value;
}

function assertObservedHeader(
  value: string,
  assertion: Stage42CalDavResponseHeaderAssertion,
  requestId: string,
) {
  if (assertion.pattern.includes("{{")) {
    const expected = assertion.pattern.replace(/^\^/u, "").replace(/\$$/u, "");
    if (value !== expected) {
      invalid(`response header ${assertion.name} changed at ${requestId}`);
    }
    return;
  }
  let pattern: RegExp;
  try {
    pattern = new RegExp(assertion.pattern, "u");
  } catch {
    return invalid(`response header pattern is invalid at ${requestId}`);
  }
  if (!pattern.test(value)) {
    invalid(`response header ${assertion.name} changed at ${requestId}`);
  }
}

function assertObservedStateShape(value: unknown, detail: string): Stage42CalDavObservedState {
  const state = record(value, `${detail} is invalid`);
  exactKeys(state, ["booking", "calendarObject", "syncChanges"], `${detail} fields changed`);
  if (state.booking !== null) {
    const booking = record(state.booking, `${detail} booking is invalid`);
    exactKeys(
      booking,
      ["endAt", "partySize", "serviceOfferingId", "startAt", "status"],
      `${detail} booking fields changed`,
    );
    if (
      typeof booking.endAt !== "string"
      || typeof booking.partySize !== "number"
      || typeof booking.serviceOfferingId !== "string"
      || typeof booking.startAt !== "string"
      || typeof booking.status !== "string"
    ) invalid(`${detail} booking values are invalid`);
  }
  if (state.calendarObject !== null) {
    const calendarObject = record(
      state.calendarObject,
      `${detail} calendar object is invalid`,
    );
    exactKeys(
      calendarObject,
      ["content", "etag", "sequence", "uid"],
      `${detail} calendar object fields changed`,
    );
    if (
      typeof calendarObject.content !== "string"
      || typeof calendarObject.etag !== "string"
      || typeof calendarObject.sequence !== "number"
      || typeof calendarObject.uid !== "string"
    ) invalid(`${detail} calendar object values are invalid`);
  }
  if (!Array.isArray(state.syncChanges)) {
    return invalid(`${detail} sync changes are invalid`);
  }
  for (const entry of state.syncChanges) {
    const change = record(entry, `${detail} sync change is invalid`);
    exactKeys(change, ["deleted", "etag", "sequence"], `${detail} sync change fields changed`);
    if (
      typeof change.deleted !== "boolean"
      || (change.etag !== null && typeof change.etag !== "string")
      || typeof change.sequence !== "number"
    ) invalid(`${detail} sync change values are invalid`);
  }
  return state as unknown as Stage42CalDavObservedState;
}

const stableUid = "profile-booking@example.invalid" as const;

function expectedObservedState(
  profile: Stage42CalDavClientProfile,
  operation: string,
  createEtag: string,
  updateEtag: string,
): Stage42CalDavObservedState {
  if (["discovery", "principal", "home", "list"].includes(operation)) {
    return { booking: null, calendarObject: null, syncChanges: [] };
  }
  const updated = ["update", "sync-update", "delete", "sync-delete"]
    .includes(operation);
  const deleted = ["delete", "sync-delete"].includes(operation);
  const bodyOperation = updated ? "update" : "create";
  const content = profile.requests.find(({ operation: candidate }) => (
    candidate === bodyOperation
  ))?.body;
  if (content === null || content === undefined) {
    return invalid(`calendar object body is missing for ${profile.profileId}`);
  }
  return {
    booking: {
      endAt: updated
        ? "2026-08-01T12:00:00.000Z"
        : "2026-08-01T10:00:00.000Z",
      partySize: 1,
      serviceOfferingId: "offering-1",
      startAt: updated
        ? "2026-08-01T11:00:00.000Z"
        : "2026-08-01T09:00:00.000Z",
      status: deleted ? "CANCELLED" : "CONFIRMED",
    },
    calendarObject: deleted ? null : {
      content,
      etag: updated ? updateEtag : createEtag,
      sequence: updated ? 1 : 0,
      uid: stableUid,
    },
    syncChanges: [
      { deleted: false, etag: createEtag, sequence: 1 },
      ...(updated
        ? [{ deleted: false, etag: updateEtag, sequence: 2 }]
        : []),
      ...(deleted
        ? [{ deleted: true, etag: null, sequence: 3 }]
        : []),
    ],
  };
}

export function assertStage42CalDavProfileEvidence(
  input: unknown,
  options: {
    readonly expectedCommit: string;
    readonly profiles: readonly Stage42CalDavClientProfile[];
  },
): Stage42CalDavProfileEvidence {
  const evidence = record(input, "evidence must be a data object");
  exactKeys(
    evidence,
    ["profileResults", "schemaVersion", "sourceCommit"],
    "evidence fields changed",
  );
  if (evidence.schemaVersion !== 1) return invalid("evidence schema changed");
  if (evidence.sourceCommit !== options.expectedCommit) {
    return invalid("evidence source commit changed");
  }
  if (!Array.isArray(evidence.profileResults)) {
    return invalid("profile result coverage is missing");
  }
  if (evidence.profileResults.length !== options.profiles.length) {
    return invalid("profile result coverage is incomplete");
  }
  const applicationPasswordIds = new Set<string>();
  const secretFingerprints = new Set<string>();
  const resultIds = new Set<string>();
  const profileResults = evidence.profileResults.map((entry, index) => {
    const result = record(entry, "profile result is invalid");
    exactKeys(result, [
      "applicationPassword",
      "cleanup",
      "createEtag",
      "finalState",
      "profileDigest",
      "profileId",
      "requests",
      "resultId",
      "syncTokens",
      "traceDigest",
      "updateEtag",
    ], "profile result fields changed");
    const expected = options.profiles[index];
    if (expected === undefined || result.profileId !== expected.profileId) {
      return invalid("profile result order or identifier changed");
    }
    if (result.profileDigest !== expected.profileDigest) {
      return invalid(`profile digest changed for ${expected.profileId}`);
    }
    if (result.resultId !== expected.resultId) {
      return invalid(`profile result identifier changed for ${expected.profileId}`);
    }
    if (resultIds.has(String(result.resultId))) {
      return invalid("duplicate profile result identifier is present");
    }
    resultIds.add(String(result.resultId));
    const applicationPassword = record(
      result.applicationPassword,
      "application password evidence is invalid",
    );
    exactKeys(
      applicationPassword,
      ["applicationPasswordId", "scopes", "secretFingerprint"],
      "application password evidence fields changed or raw secret was emitted",
    );
    if (
      typeof applicationPassword.applicationPasswordId !== "string"
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
        .test(applicationPassword.applicationPasswordId)
    ) return invalid("application password identifier is invalid");
    if (applicationPasswordIds.has(applicationPassword.applicationPasswordId)) {
      return invalid("application password identifier is duplicated");
    }
    applicationPasswordIds.add(applicationPassword.applicationPasswordId);
    if (canonicalJson(applicationPassword.scopes) !== canonicalJson([
      "calendar:read",
      "calendar:write",
    ])) return invalid("application password scopes changed");
    if (
      typeof applicationPassword.secretFingerprint !== "string"
      || !/^[a-f0-9]{64}$/u.test(applicationPassword.secretFingerprint)
    ) return invalid("application password secret fingerprint is invalid");
    if (secretFingerprints.has(applicationPassword.secretFingerprint)) {
      return invalid("application password secret fingerprint is duplicated");
    }
    secretFingerprints.add(applicationPassword.secretFingerprint);
    const createEtag = assertEtag(result.createEtag, "create ETag is invalid");
    const updateEtag = assertEtag(result.updateEtag, "update ETag is invalid");
    if (createEtag === updateEtag) return invalid("update ETag did not change");
    if (!Array.isArray(result.requests)) {
      return invalid(`request evidence is missing for ${expected.profileId}`);
    }
    if (result.requests.length !== expected.requests.length) {
      return invalid(`request evidence coverage is incomplete for ${expected.profileId}`);
    }
    const requests = result.requests.map((requestEntry, requestIndex) => {
      const request = record(requestEntry, "request evidence is invalid");
      const expectedRequest = expected.requests[requestIndex];
      if (expectedRequest === undefined) return invalid("request evidence contains an extra entry");
      exactKeys(
        request,
        ["id", "method", "operation", "path", "requestDigest", "response", "state"],
        `request evidence fields changed at ${expectedRequest.id}`,
      );
      for (const key of ["id", "method", "operation", "path", "requestDigest"] as const) {
        const value = expectedRequest[key];
        if (canonicalJson(request[key]) !== canonicalJson(value)) {
          return invalid(`request ${key} changed at ${expectedRequest.id}`);
        }
      }
      const response = record(
        request.response,
        `observed response is invalid at ${expectedRequest.id}`,
      );
      exactKeys(
        response,
        ["body", "headers", "status"],
        `observed response fields changed at ${expectedRequest.id}`,
      );
      if (response.status !== expectedRequest.status) {
        return invalid(`response status changed at ${expectedRequest.id}`);
      }
      if (typeof response.body !== "string") {
        return invalid(`response body is invalid at ${expectedRequest.id}`);
      }
      for (const fragment of expectedRequest.bodyIncludes) {
        if (!response.body.includes(fragment)) {
          return invalid(`response body assertion failed at ${expectedRequest.id}`);
        }
      }
      const headers = record(
        response.headers,
        `observed response headers are invalid at ${expectedRequest.id}`,
      );
      exactKeys(
        headers,
        expectedRequest.responseHeaders.map(({ name }) => name),
        `observed response header fields changed at ${expectedRequest.id}`,
      );
      for (const assertion of expectedRequest.responseHeaders) {
        const value = headers[assertion.name];
        if (typeof value !== "string") {
          return invalid(`response header ${assertion.name} is missing at ${expectedRequest.id}`);
        }
        assertObservedHeader(value, assertion, expectedRequest.id);
      }
      if (
        expectedRequest.operation === "create"
        && headers.etag !== createEtag
      ) return invalid("create response ETag does not match observed state");
      if (
        expectedRequest.operation === "update"
        && headers.etag !== updateEtag
      ) return invalid("update response ETag does not match observed state");
      const state = assertObservedStateShape(
        request.state,
        `request state at ${expectedRequest.id}`,
      );
      const expectedState = expectedObservedState(
        expected,
        expectedRequest.operation,
        createEtag,
        updateEtag,
      );
      if (canonicalJson(state) !== canonicalJson(expectedState)) {
        return invalid(
          `${expectedRequest.stateAssertion} request state changed at ${expectedRequest.id}`,
        );
      }
      return Object.freeze({
        id: expectedRequest.id,
        method: expectedRequest.method,
        operation: expectedRequest.operation,
        path: expectedRequest.path,
        requestDigest: expectedRequest.requestDigest,
        response: Object.freeze({
          body: response.body,
          headers: Object.freeze(headers as Record<string, string>),
          status: response.status,
        }),
        state,
      });
    });
    if (result.traceDigest !== digestStage42CalDavTrace(requests)) {
      return invalid(`trace digest changed for ${expected.profileId}`);
    }
    const finalState = record(result.finalState, "final state evidence is invalid");
    exactKeys(
      finalState,
      ["booking", "calendarObject", "stableUid", "syncChanges"],
      "final state fields changed",
    );
    if (finalState.stableUid !== stableUid) {
      return invalid(`final state stable UID changed for ${expected.profileId}`);
    }
    const observedFinalState = assertObservedStateShape({
      booking: finalState.booking,
      calendarObject: finalState.calendarObject,
      syncChanges: finalState.syncChanges,
    }, "final state");
    const expectedFinalState = expectedObservedState(
      expected,
      "sync-delete",
      createEtag,
      updateEtag,
    );
    if (canonicalJson(observedFinalState) !== canonicalJson(expectedFinalState)) {
      return invalid(`final state sync tombstone or sequence changed for ${expected.profileId}`);
    }
    const cleanup = record(result.cleanup, "cleanup evidence is invalid");
    exactKeys(
      cleanup,
      ["hostClosed", "temporaryDirectoryRemoved"],
      "cleanup evidence fields changed",
    );
    if (
      cleanup.hostClosed !== true
      || cleanup.temporaryDirectoryRemoved !== true
    ) return invalid(`cleanup is incomplete for ${expected.profileId}`);
    if (
      !Array.isArray(result.syncTokens)
      || canonicalJson(result.syncTokens) !== canonicalJson([
        "urn:reserbase:sync:1",
        "urn:reserbase:sync:2",
        "urn:reserbase:sync:3",
      ])
    ) return invalid("sync token evidence is incomplete or changed");
    return Object.freeze({
      applicationPassword: Object.freeze({
        applicationPasswordId: applicationPassword.applicationPasswordId,
        scopes: Object.freeze([
          "calendar:read",
          "calendar:write",
        ]) as readonly ["calendar:read", "calendar:write"],
        secretFingerprint: applicationPassword.secretFingerprint,
      }),
      cleanup: Object.freeze({
        hostClosed: true as const,
        temporaryDirectoryRemoved: true as const,
      }),
      createEtag,
      finalState: Object.freeze({ ...observedFinalState, stableUid }),
      profileDigest: expected.profileDigest,
      profileId: expected.profileId,
      requests: Object.freeze(requests),
      resultId: expected.resultId,
      syncTokens: Object.freeze([
        "urn:reserbase:sync:1",
        "urn:reserbase:sync:2",
        "urn:reserbase:sync:3",
      ]) as readonly [string, string, string],
      traceDigest: result.traceDigest as string,
      updateEtag,
    });
  });
  return Object.freeze({
    profileResults: Object.freeze(profileResults),
    schemaVersion: 1 as const,
    sourceCommit: evidence.sourceCommit as string,
  });
}
