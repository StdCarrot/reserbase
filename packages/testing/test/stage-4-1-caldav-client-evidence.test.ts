import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import {
  STAGE_4_1_CALDAV_CLIENT_OPERATIONS,
  validateStage41CalDavClientEvidence,
  type Stage41CalDavClientProfileTarget,
} from "../src/stage-4-1/caldav-client-evidence.js";

const targets = Object.freeze([
  Object.freeze({
    clientVersion: "16.0 (3036.4.14)",
    platform: "macOS 26.5.2 (25F84)",
    profileId: "apple-calendar" as const,
  }),
  Object.freeze({
    clientVersion: "153.0",
    platform: "macOS 26.5.2 (25F84)",
    profileId: "thunderbird" as const,
  }),
  Object.freeze({
    clientVersion: "4.5.18-ose",
    platform: "Android 17 / API 37 emulator, arm64-v8a",
    profileId: "davx5" as const,
  }),
]) satisfies readonly Stage41CalDavClientProfileTarget[];

const methods = Object.freeze({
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
} as const);

const paths = Object.freeze({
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
} as const);

const statuses = Object.freeze({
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
} as const);

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => (
    rm(directory, { force: true, recursive: true })
  )));
});

function trace() {
  return STAGE_4_1_CALDAV_CLIENT_OPERATIONS.map((operation, index) => ({
    method: methods[operation],
    operation,
    pathShape: paths[operation],
    sequence: index + 1,
    status: statuses[operation],
  }));
}

async function evidence() {
  const directory = await mkdtemp(join(tmpdir(), "reserbase-stage-4-1-client-"));
  directories.push(directory);
  const commit = "1234567890abcdef1234567890abcdef12345678";
  const aggregate = {
    commit,
    results: targets.map(({ profileId }) => ({
      profileId,
      resultFile: `${profileId}.result.json`,
    })),
    schemaVersion: 1,
  };
  for (const target of targets) {
    const clientTrace = trace();
    const traceFile = `${target.profileId}.trace.json`;
    const traceBytes = `${JSON.stringify(clientTrace, null, 2)}\n`;
    const result = {
      clientVersion: target.clientVersion,
      commit,
      finalBookingState: {
        bookingCount: 1,
        calendarObjectCount: 0,
        matches: true,
        status: "CANCELLED",
        tombstonePresent: true,
      },
      finishedAt: "2026-07-26T01:02:03.000Z",
      operations: STAGE_4_1_CALDAV_CLIENT_OPERATIONS.map((operation) => ({
        operation,
        status: "pass",
      })),
      overall: "pass",
      platform: target.platform,
      profileId: target.profileId,
      schemaVersion: 1,
      startedAt: "2026-07-26T01:01:03.000Z",
      traceFile,
      traceSha256: createHash("sha256").update(traceBytes).digest("hex"),
    };
    await writeFile(join(directory, traceFile), traceBytes);
    await writeFile(
      join(directory, `${target.profileId}.result.json`),
      `${JSON.stringify(result, null, 2)}\n`,
    );
  }
  const manifestPath = join(directory, "manifest.json");
  await writeFile(manifestPath, `${JSON.stringify(aggregate, null, 2)}\n`);
  return { aggregate, commit, directory, manifestPath };
}

describe("Stage 4.1 CalDAV actual-client evidence", () => {
  test("validates exactly three selected clients and their trace digests", async () => {
    const fixture = await evidence();

    await expect(validateStage41CalDavClientEvidence({
      expectedCommit: fixture.commit,
      expectedProfiles: targets,
      manifestPath: fixture.manifestPath,
    })).resolves.toMatchObject({
      commit: fixture.commit,
      results: targets.map(({ profileId }) => ({ profileId })),
    });
  });

  test.each([
    "missing client",
    "duplicate profile",
    "mismatched commit",
    "stale consistent commit",
    "selected version mismatch",
    "skipped operation",
    "reordered trace",
    "empty digest",
    "path traversal",
    "unknown field",
  ])("rejects %s", async (failure) => {
    const fixture = await evidence();
    if (failure === "missing client") fixture.aggregate.results.pop();
    if (failure === "duplicate profile") {
      fixture.aggregate.results[2] = { ...fixture.aggregate.results[1]! };
    }
    if (failure === "mismatched commit") fixture.aggregate.commit = "a".repeat(40);
    if (failure === "stale consistent commit") {
      fixture.aggregate.commit = "a".repeat(40);
      for (const { profileId } of targets) {
        const resultPath = join(fixture.directory, `${profileId}.result.json`);
        const result = JSON.parse(await import("node:fs/promises").then(
          ({ readFile }) => readFile(resultPath, "utf8"),
        )) as Record<string, unknown>;
        result.commit = fixture.aggregate.commit;
        await writeFile(resultPath, `${JSON.stringify(result, null, 2)}\n`);
      }
    }
    await writeFile(
      fixture.manifestPath,
      `${JSON.stringify(fixture.aggregate, null, 2)}\n`,
    );
    if (
      failure === "selected version mismatch"
      || failure === "skipped operation"
      || failure === "reordered trace"
      || failure === "empty digest"
      || failure === "path traversal"
      || failure === "unknown field"
    ) {
      const resultPath = join(fixture.directory, "apple-calendar.result.json");
      const result = JSON.parse(await import("node:fs/promises").then(
        ({ readFile }) => readFile(resultPath, "utf8"),
      )) as Record<string, unknown>;
      if (failure === "selected version mismatch") result.clientVersion = "0.0";
      if (failure === "skipped operation") {
        (result.operations as unknown[]).pop();
      }
      if (failure === "reordered trace") {
        const tracePath = join(fixture.directory, "apple-calendar.trace.json");
        const clientTrace = trace();
        [clientTrace[0], clientTrace[1]] = [clientTrace[1]!, clientTrace[0]!];
        const traceBytes = `${JSON.stringify(clientTrace.map((entry, index) => ({
          ...entry,
          sequence: index + 1,
        })), null, 2)}\n`;
        await writeFile(tracePath, traceBytes);
        result.traceSha256 = createHash("sha256").update(traceBytes).digest("hex");
      }
      if (failure === "empty digest") result.traceSha256 = "";
      if (failure === "path traversal") {
        result.traceFile = "../apple-calendar.trace.json";
      }
      if (failure === "unknown field") result.secret = "must-not-be-accepted";
      await writeFile(resultPath, `${JSON.stringify(result, null, 2)}\n`);
    }

    await expect(validateStage41CalDavClientEvidence({
      expectedCommit: fixture.commit,
      expectedProfiles: targets,
      manifestPath: fixture.manifestPath,
    })).rejects.toThrow();
  });

  test("rejects missing, mismatched, or credential-shaped trace artifacts", async () => {
    const missing = await evidence();
    await rm(join(missing.directory, "davx5.trace.json"));
    await expect(validateStage41CalDavClientEvidence({
      expectedCommit: missing.commit,
      expectedProfiles: targets,
      manifestPath: missing.manifestPath,
    })).rejects.toThrow();

    const mismatched = await evidence();
    await writeFile(join(mismatched.directory, "thunderbird.trace.json"), "[]\n");
    await expect(validateStage41CalDavClientEvidence({
      expectedCommit: mismatched.commit,
      expectedProfiles: targets,
      manifestPath: mismatched.manifestPath,
    })).rejects.toThrow("digest");

    const unsafe = await evidence();
    const unsafePath = join(unsafe.directory, "apple-calendar.trace.json");
    const unsafeTrace = trace().map((entry, index) => (
      index === 0 ? { ...entry, authorization: "Basic secret" } : entry
    ));
    const unsafeBytes = `${JSON.stringify(unsafeTrace, null, 2)}\n`;
    await writeFile(unsafePath, unsafeBytes);
    const resultPath = join(unsafe.directory, "apple-calendar.result.json");
    const result = JSON.parse(await import("node:fs/promises").then(
      ({ readFile }) => readFile(resultPath, "utf8"),
    )) as Record<string, unknown>;
    result.traceSha256 = createHash("sha256").update(unsafeBytes).digest("hex");
    await writeFile(resultPath, `${JSON.stringify(result, null, 2)}\n`);
    await expect(validateStage41CalDavClientEvidence({
      expectedCommit: unsafe.commit,
      expectedProfiles: targets,
      manifestPath: unsafe.manifestPath,
    })).rejects.toThrow();
  });
});
