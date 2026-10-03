import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export const STAGE_4_1_CALDAV_CLIENT_PROFILE_IDS = Object.freeze([
  "apple-calendar",
  "thunderbird",
  "davx5",
] as const);

export type Stage41CalDavClientProfileId =
  typeof STAGE_4_1_CALDAV_CLIENT_PROFILE_IDS[number];

export const STAGE_4_1_CALDAV_CLIENT_OPERATIONS = Object.freeze([
  "discovery",
  "principal",
  "home-set",
  "collection-list",
  "create",
  "calendar-query",
  "calendar-multiget",
  "sync",
  "update",
  "delete",
] as const);

export type Stage41CalDavClientOperation =
  typeof STAGE_4_1_CALDAV_CLIENT_OPERATIONS[number];

export type Stage41CalDavClientProfileTarget = Readonly<{
  clientVersion: string;
  platform: string;
  profileId: Stage41CalDavClientProfileId;
}>;

const commitPattern = /^[a-f0-9]{40}$/u;
const digestPattern = /^[a-f0-9]{64}$/u;
const operationSet = new Set<string>(STAGE_4_1_CALDAV_CLIENT_OPERATIONS);
const profileSet = new Set<string>(STAGE_4_1_CALDAV_CLIENT_PROFILE_IDS);
const expectedMethods: Readonly<Record<Stage41CalDavClientOperation, string>> = {
  discovery: "PROPFIND",
  principal: "PROPFIND",
  "home-set": "PROPFIND",
  "collection-list": "PROPFIND",
  "calendar-query": "REPORT",
  "calendar-multiget": "REPORT",
  sync: "REPORT",
  create: "PUT",
  update: "PUT",
  delete: "DELETE",
};
const expectedStatuses: Readonly<Record<Stage41CalDavClientOperation, number>> = {
  discovery: 207,
  principal: 207,
  "home-set": 207,
  "collection-list": 207,
  "calendar-query": 207,
  "calendar-multiget": 207,
  sync: 207,
  create: 201,
  update: 204,
  delete: 204,
};
const expectedPaths: Readonly<Record<Stage41CalDavClientOperation, string>> = {
  discovery: "/reserbase/dav",
  principal: "/reserbase/dav/principals/{principalId}/",
  "home-set": "/reserbase/dav/calendars/{principalId}/",
  "collection-list": "/reserbase/dav/calendars/{principalId}/bookings/",
  "calendar-query": "/reserbase/dav/calendars/{principalId}/bookings/",
  "calendar-multiget": "/reserbase/dav/calendars/{principalId}/bookings/",
  sync: "/reserbase/dav/calendars/{principalId}/bookings/",
  create: "/reserbase/dav/calendars/{principalId}/bookings/{objectId}.ics",
  update: "/reserbase/dav/calendars/{principalId}/bookings/{objectId}.ics",
  delete: "/reserbase/dav/calendars/{principalId}/bookings/{objectId}.ics",
};

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value as Record<string, unknown>;
}

function exactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  label: string,
) {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (
    actual.length !== expected.length
    || actual.some((key, index) => key !== expected[index])
  ) {
    throw new TypeError(`${label} contains unknown or missing fields.`);
  }
}

function text(value: unknown, label: string, maximum = 256) {
  if (
    typeof value !== "string"
    || value.trim() !== value
    || value.length === 0
    || Array.from(value).length > maximum
  ) throw new TypeError(`${label} is invalid.`);
  return value;
}

function profileId(value: unknown): Stage41CalDavClientProfileId {
  const candidate = text(value, "CalDAV client profile identifier", 32);
  if (!profileSet.has(candidate)) {
    throw new TypeError("CalDAV client profile identifier is unknown.");
  }
  return candidate as Stage41CalDavClientProfileId;
}

function operation(value: unknown): Stage41CalDavClientOperation {
  const candidate = text(value, "CalDAV client operation", 32);
  if (!operationSet.has(candidate)) {
    throw new TypeError("CalDAV client operation is unknown.");
  }
  return candidate as Stage41CalDavClientOperation;
}

function relativeArtifact(
  value: unknown,
  expected: string,
  label: string,
) {
  const candidate = text(value, label, 128);
  if (candidate !== expected || basename(candidate) !== candidate) {
    throw new TypeError(`${label} must be the reviewed relative artifact name.`);
  }
  return candidate;
}

function timestamp(value: unknown, label: string) {
  const candidate = text(value, label, 64);
  const instant = new Date(candidate);
  if (Number.isNaN(instant.getTime()) || instant.toISOString() !== candidate) {
    throw new TypeError(`${label} is invalid.`);
  }
  return instant;
}

async function json(path: string, label: string) {
  let source: string;
  try {
    source = await readFile(path, "utf8");
  } catch (error) {
    throw new Error(`${label} is missing.`, { cause: error });
  }
  try {
    return JSON.parse(source) as unknown;
  } catch (error) {
    throw new TypeError(`${label} is not valid JSON.`, { cause: error });
  }
}

function validateExpectedProfiles(
  value: readonly Stage41CalDavClientProfileTarget[],
) {
  if (!Array.isArray(value) || value.length !== 3) {
    throw new TypeError("Exactly three reviewed CalDAV client profiles are required.");
  }
  const targets = new Map<Stage41CalDavClientProfileId, Stage41CalDavClientProfileTarget>();
  for (const rawTarget of value) {
    const target = record(rawTarget, "Reviewed CalDAV client profile");
    exactKeys(
      target,
      ["clientVersion", "platform", "profileId"],
      "Reviewed CalDAV client profile",
    );
    const id = profileId(target.profileId);
    if (targets.has(id)) {
      throw new TypeError("Reviewed CalDAV client profiles contain a duplicate.");
    }
    targets.set(id, Object.freeze({
      clientVersion: text(target.clientVersion, "Reviewed client version"),
      platform: text(target.platform, "Reviewed client platform"),
      profileId: id,
    }));
  }
  if (STAGE_4_1_CALDAV_CLIENT_PROFILE_IDS.some((id) => !targets.has(id))) {
    throw new TypeError("A reviewed CalDAV client profile is missing.");
  }
  return targets;
}

function validateTrace(value: unknown) {
  if (!Array.isArray(value) || value.length < STAGE_4_1_CALDAV_CLIENT_OPERATIONS.length) {
    throw new TypeError("CalDAV client trace is incomplete.");
  }
  let requiredIndex = 0;
  const entries = value.map((rawEntry, index) => {
    const entry = record(rawEntry, "CalDAV client trace entry");
    exactKeys(
      entry,
      ["method", "operation", "pathShape", "sequence", "status"],
      "CalDAV client trace entry",
    );
    const id = operation(entry.operation);
    if (
      entry.sequence !== index + 1
      || entry.method !== expectedMethods[id]
      || entry.pathShape !== expectedPaths[id]
      || entry.status !== expectedStatuses[id]
    ) throw new TypeError(`CalDAV client trace entry ${id} is invalid.`);
    if (id === STAGE_4_1_CALDAV_CLIENT_OPERATIONS[requiredIndex]) {
      requiredIndex += 1;
    }
    return Object.freeze({
      method: entry.method as string,
      operation: id,
      pathShape: entry.pathShape as string,
      sequence: entry.sequence as number,
      status: entry.status as number,
    });
  });
  if (requiredIndex !== STAGE_4_1_CALDAV_CLIENT_OPERATIONS.length) {
    throw new TypeError("CalDAV client trace omits or reorders a required operation.");
  }
  return Object.freeze(entries);
}

function validateOperationResults(value: unknown) {
  if (!Array.isArray(value) || value.length !== STAGE_4_1_CALDAV_CLIENT_OPERATIONS.length) {
    throw new TypeError("CalDAV client operation results are incomplete.");
  }
  return Object.freeze(value.map((rawEntry, index) => {
    const entry = record(rawEntry, "CalDAV client operation result");
    exactKeys(entry, ["operation", "status"], "CalDAV client operation result");
    if (
      operation(entry.operation) !== STAGE_4_1_CALDAV_CLIENT_OPERATIONS[index]
      || entry.status !== "pass"
    ) throw new TypeError("A CalDAV client operation was skipped or failed.");
    return Object.freeze({
      operation: entry.operation as Stage41CalDavClientOperation,
      status: "pass" as const,
    });
  }));
}

export async function validateStage41CalDavClientEvidence(input: Readonly<{
  expectedCommit: string;
  expectedProfiles: readonly Stage41CalDavClientProfileTarget[];
  manifestPath: string;
}>) {
  if (typeof input?.manifestPath !== "string" || !input.manifestPath.startsWith("/")) {
    throw new TypeError("CalDAV client evidence manifest path must be absolute.");
  }
  if (typeof input.expectedCommit !== "string" || !commitPattern.test(input.expectedCommit)) {
    throw new TypeError("Expected Stage 4.1 commit is invalid.");
  }
  const expectedProfiles = validateExpectedProfiles(input.expectedProfiles);
  const aggregate = record(
    await json(input.manifestPath, "CalDAV client evidence manifest"),
    "CalDAV client evidence manifest",
  );
  exactKeys(
    aggregate,
    ["commit", "results", "schemaVersion"],
    "CalDAV client evidence manifest",
  );
  if (
    aggregate.schemaVersion !== 1
    || aggregate.commit !== input.expectedCommit
    || !commitPattern.test(String(aggregate.commit))
  ) {
    throw new TypeError("CalDAV client evidence manifest version or commit is invalid.");
  }
  if (!Array.isArray(aggregate.results) || aggregate.results.length !== 3) {
    throw new TypeError("CalDAV client evidence must contain exactly three results.");
  }
  const directory = dirname(input.manifestPath);
  const seen = new Set<Stage41CalDavClientProfileId>();
  const validatedResults = [];
  for (const rawReference of aggregate.results) {
    const reference = record(rawReference, "CalDAV client result reference");
    exactKeys(reference, ["profileId", "resultFile"], "CalDAV client result reference");
    const id = profileId(reference.profileId);
    if (seen.has(id)) throw new TypeError("CalDAV client result profile is duplicated.");
    seen.add(id);
    const resultFile = relativeArtifact(
      reference.resultFile,
      `${id}.result.json`,
      "CalDAV client result file",
    );
    const result = record(
      await json(join(directory, resultFile), `${id} CalDAV client result`),
      `${id} CalDAV client result`,
    );
    exactKeys(result, [
      "clientVersion",
      "commit",
      "finalBookingState",
      "finishedAt",
      "operations",
      "overall",
      "platform",
      "profileId",
      "schemaVersion",
      "startedAt",
      "traceFile",
      "traceSha256",
    ], `${id} CalDAV client result`);
    const expected = expectedProfiles.get(id)!;
    if (
      result.schemaVersion !== 1
      || result.profileId !== id
      || result.commit !== aggregate.commit
      || result.clientVersion !== expected.clientVersion
      || result.platform !== expected.platform
      || result.overall !== "pass"
      || !digestPattern.test(String(result.traceSha256))
    ) throw new TypeError(`${id} CalDAV client result does not match the reviewed target.`);
    const startedAt = timestamp(result.startedAt, "CalDAV client start time");
    const finishedAt = timestamp(result.finishedAt, "CalDAV client finish time");
    if (finishedAt < startedAt) throw new TypeError("CalDAV client result time range is invalid.");
    const finalState = record(result.finalBookingState, "CalDAV final booking state");
    exactKeys(finalState, [
      "bookingCount",
      "calendarObjectCount",
      "matches",
      "status",
      "tombstonePresent",
    ], "CalDAV final booking state");
    if (
      finalState.bookingCount !== 1
      || finalState.calendarObjectCount !== 0
      || finalState.matches !== true
      || finalState.status !== "CANCELLED"
      || finalState.tombstonePresent !== true
    ) {
      throw new TypeError("CalDAV final booking state does not match.");
    }
    const traceFile = relativeArtifact(
      result.traceFile,
      `${id}.trace.json`,
      "CalDAV client trace file",
    );
    let traceBytes: Buffer;
    try {
      traceBytes = await readFile(join(directory, traceFile));
    } catch (error) {
      throw new Error(`${id} CalDAV client trace is missing.`, { cause: error });
    }
    const digest = createHash("sha256").update(traceBytes).digest("hex");
    if (digest !== result.traceSha256) {
      throw new TypeError(`${id} CalDAV client trace digest does not match.`);
    }
    let traceValue: unknown;
    try {
      traceValue = JSON.parse(traceBytes.toString("utf8"));
    } catch (error) {
      throw new TypeError(`${id} CalDAV client trace is not valid JSON.`, { cause: error });
    }
    validatedResults.push(Object.freeze({
      clientVersion: expected.clientVersion,
      commit: aggregate.commit as string,
      finalBookingState: Object.freeze({
        bookingCount: 1 as const,
        calendarObjectCount: 0 as const,
        matches: true as const,
        status: "CANCELLED" as const,
        tombstonePresent: true as const,
      }),
      finishedAt: finishedAt.toISOString(),
      operations: validateOperationResults(result.operations),
      overall: "pass" as const,
      platform: expected.platform,
      profileId: id,
      startedAt: startedAt.toISOString(),
      trace: validateTrace(traceValue),
      traceFile,
      traceSha256: digest,
    }));
  }
  if (STAGE_4_1_CALDAV_CLIENT_PROFILE_IDS.some((id) => !seen.has(id))) {
    throw new TypeError("A required CalDAV client result is missing.");
  }
  return Object.freeze({
    commit: aggregate.commit as string,
    results: Object.freeze(validatedResults),
    schemaVersion: 1 as const,
  });
}
