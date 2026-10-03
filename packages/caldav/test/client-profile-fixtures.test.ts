import { readFileSync } from "node:fs";

import { describe, expect, test, vi } from "vitest";

import {
  createDavRouter,
  createMemoryCalendarStore,
  type DavAuthenticationContext,
  type DavBookingOperationPort,
} from "../src/index.js";

const fixtureRoot = new URL("./fixtures/client-profiles/", import.meta.url);
const origin = "https://calendar.example.test";
const values = Object.freeze({
  basePath: "/reserbase/dav",
  collectionHref: "/reserbase/dav/calendars/principal-1/bookings/",
  credential: "normalized-application-password",
  homeHref: "/reserbase/dav/calendars/principal-1/",
  objectHref:
    "/reserbase/dav/calendars/principal-1/bookings/profile-booking.ics",
  origin,
  principalHref: "/reserbase/dav/principals/principal-1/",
});

const requiredOperations = Object.freeze([
  "discovery",
  "principal",
  "home",
  "list",
  "create",
  "query",
  "multiget",
  "sync-initial",
  "update-stale",
  "update",
  "sync-update",
  "delete",
  "sync-delete",
]);

type HeaderExpectation = Readonly<{
  name: string;
  pattern: string;
}>;

type ClientRequestFixture = Readonly<{
  bodyFile?: string;
  bodyKey?: string;
  expected: Readonly<{
    bodyIncludes: readonly string[];
    headers: readonly HeaderExpectation[];
    status: number;
  }>;
  headers: Readonly<Record<string, string>>;
  id: string;
  method: "DELETE" | "PROPFIND" | "PUT" | "REPORT";
  operation: string;
  path: string;
  productionReplay: boolean;
}>;

type ClientProfile = Readonly<{
  clientBuild: string | null;
  clientName: string;
  clientVersion: string;
  platform: string;
  profileId: "apple-calendar" | "davx5" | "thunderbird";
  provenance: Readonly<{
    reviewedOn: string;
    fixtureSource: string;
    normalization: string;
    versionSource: string;
  }>;
  requests: readonly ClientRequestFixture[];
  standardsProbeOperations: readonly string[];
}>;

type ClientProfileManifest = Readonly<{
  reviewDate: string;
  normalization: Readonly<{
    host: string;
    objectIdentifier: string;
    personalData: string;
    principalIdentifier: string;
  }>;
  profiles: readonly ClientProfile[];
  schemaVersion: 1;
}>;

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function exactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  label: string,
): void {
  expect(Object.keys(value).sort(), `${label} fields`).toEqual([...keys].sort());
}

function nonEmptyString(value: unknown, label: string): string {
  expect(typeof value, label).toBe("string");
  expect((value as string).length, label).toBeGreaterThan(0);
  return value as string;
}

function validateManifest(value: unknown): ClientProfileManifest {
  const manifest = record(value, "manifest");
  exactKeys(
    manifest,
    ["reviewDate", "normalization", "profiles", "schemaVersion"],
    "manifest",
  );
  expect(manifest.schemaVersion).toBe(1);
  expect(manifest.reviewDate).toMatch(/^\d{4}-\d{2}-\d{2}$/u);

  const normalization = record(manifest.normalization, "normalization");
  exactKeys(normalization, [
    "host",
    "objectIdentifier",
    "personalData",
    "principalIdentifier",
  ], "normalization");
  Object.entries(normalization).forEach(([key, item]) => {
    nonEmptyString(item, `normalization.${key}`);
  });

  expect(Array.isArray(manifest.profiles)).toBe(true);
  expect(manifest.profiles).toHaveLength(3);
  for (const untypedProfile of manifest.profiles as unknown[]) {
    const profile = record(untypedProfile, "profile");
    exactKeys(profile, [
      "clientBuild",
      "clientName",
      "clientVersion",
      "platform",
      "profileId",
      "provenance",
      "requests",
      "standardsProbeOperations",
    ], "profile");
    expect(["apple-calendar", "davx5", "thunderbird"])
      .toContain(profile.profileId);
    nonEmptyString(profile.clientName, "profile.clientName");
    nonEmptyString(profile.clientVersion, "profile.clientVersion");
    nonEmptyString(profile.platform, "profile.platform");
    expect(profile.clientBuild === null || typeof profile.clientBuild === "string")
      .toBe(true);

    const provenance = record(
      profile.provenance,
      `${String(profile.profileId)} provenance`,
    );
    exactKeys(provenance, [
      "reviewedOn",
      "fixtureSource",
      "normalization",
      "versionSource",
    ], "provenance");
    expect(provenance.reviewedOn).toBe(manifest.reviewDate);
    expect(nonEmptyString(
      provenance.fixtureSource,
      "provenance.fixtureSource",
    )).toContain("not an external-client capture");
    nonEmptyString(provenance.normalization, "provenance.normalization");
    expect(nonEmptyString(provenance.versionSource, "provenance.versionSource"))
      .toMatch(/^(?:https:\/\/|local:)/u);

    expect(Array.isArray(profile.standardsProbeOperations)).toBe(true);
    expect(new Set(profile.standardsProbeOperations as string[]).size)
      .toBe((profile.standardsProbeOperations as string[]).length);
    for (const operation of profile.standardsProbeOperations as unknown[]) {
      expect(requiredOperations).toContain(operation);
    }

    expect(Array.isArray(profile.requests)).toBe(true);
    const operations: string[] = [];
    const identifiers = new Set<string>();
    for (const untypedRequest of profile.requests as unknown[]) {
      const request = record(untypedRequest, "request");
      exactKeys(request, [
        ...(request.bodyFile === undefined ? [] : ["bodyFile"]),
        ...(request.bodyKey === undefined ? [] : ["bodyKey"]),
        "expected",
        "headers",
        "id",
        "method",
        "operation",
        "path",
        "productionReplay",
      ], "request");
      const identifier = nonEmptyString(request.id, "request.id");
      expect(identifiers.has(identifier), `duplicate request ${identifier}`).toBe(false);
      identifiers.add(identifier);
      operations.push(nonEmptyString(request.operation, "request.operation"));
      expect(["DELETE", "PROPFIND", "PUT", "REPORT"]).toContain(request.method);
      expect(nonEmptyString(request.path, "request.path")).toMatch(/^\{\{[a-zA-Z]+\}\}/u);
      expect(typeof request.productionReplay).toBe("boolean");
      const headers = record(request.headers, "request.headers");
      expect(Object.keys(headers).length).toBeGreaterThan(0);
      for (const [name, headerValue] of Object.entries(headers)) {
        expect(name).toBe(name.toLowerCase());
        nonEmptyString(headerValue, `request.headers.${name}`);
      }
      if (request.bodyFile !== undefined) {
        const bodyFile = nonEmptyString(request.bodyFile, "request.bodyFile");
        const bodyKey = nonEmptyString(request.bodyKey, "request.bodyKey");
        expect(bodyFile).toMatch(new RegExp(`^${String(profile.profileId)}/`, "u"));
        const bodies = record(JSON.parse(readFileSync(
          new URL(bodyFile, fixtureRoot),
          "utf8",
        )), `${String(profile.profileId)} request bodies`);
        nonEmptyString(bodies[bodyKey], `${String(profile.profileId)}.${bodyKey}`);
      } else {
        expect(request.bodyKey).toBeUndefined();
      }
      const expected = record(request.expected, "request.expected");
      exactKeys(expected, ["bodyIncludes", "headers", "status"], "expected");
      expect(Number.isInteger(expected.status)).toBe(true);
      expect(Array.isArray(expected.bodyIncludes)).toBe(true);
      expect(Array.isArray(expected.headers)).toBe(true);
      for (const item of expected.headers as unknown[]) {
        const header = record(item, "expected header");
        exactKeys(header, ["name", "pattern"], "expected header");
        nonEmptyString(header.name, "expected header name");
        expect(() => new RegExp(
          substitute(
            nonEmptyString(header.pattern, "expected header pattern"),
            values,
          ),
          "u",
        )).not.toThrow();
      }
    }
    expect(operations).toEqual(requiredOperations);
  }

  return manifest as unknown as ClientProfileManifest;
}

function loadManifest(): ClientProfileManifest {
  return validateManifest(JSON.parse(readFileSync(
    new URL("manifest.json", fixtureRoot),
    "utf8",
  )));
}

function substitute(source: string, dynamic: Readonly<Record<string, string>>) {
  return source.replaceAll(/\{\{([a-zA-Z]+)\}\}/gu, (_, name: string) => {
    const replacement = dynamic[name];
    if (replacement === undefined) {
      throw new TypeError(`Unknown client fixture placeholder: ${name}`);
    }
    return replacement;
  });
}

function authentication(): DavAuthenticationContext {
  return Object.freeze({
    credentialId: "credential-1",
    organizationId: "organization-1",
    principalId: "principal-1",
    scopes: Object.freeze(["calendar:read", "calendar:write"]),
  });
}

function bookingOperations() {
  return {
    cancel: vi.fn(async () => {}),
    create: vi.fn(async () => ({ bookingId: "booking-1" })),
    reschedule: vi.fn(async () => ({ bookingId: "booking-1" })),
  } satisfies DavBookingOperationPort;
}

async function replay(profile: ClientProfile) {
  const bookings = bookingOperations();
  const dav = createDavRouter({
    authenticate: async () => authentication(),
    basePath: values.basePath,
    bookings,
    rateLimit: async () => true,
    store: createMemoryCalendarStore(),
  });
  const dynamic: Record<string, string> = { ...values };

  for (const fixture of profile.requests) {
    const body = fixture.bodyFile === undefined
      ? undefined
      : substitute(nonEmptyString(record(JSON.parse(readFileSync(
          new URL(fixture.bodyFile, fixtureRoot),
          "utf8",
        )), `${profile.profileId} request bodies`)[fixture.bodyKey!], fixture.id), dynamic);
    const response = await dav.handle(new Request(
      `${origin}${substitute(fixture.path, dynamic)}`,
      {
        method: fixture.method,
        headers: Object.fromEntries(Object.entries(fixture.headers).map(
          ([name, value]) => [name, substitute(value, dynamic)],
        )),
        ...(body === undefined ? {} : { body }),
      },
    ));
    const responseBody = await response?.text() ?? "";

    expect(response?.status, `${profile.profileId}/${fixture.id}`).toBe(
      fixture.expected.status,
    );
    for (const header of fixture.expected.headers) {
      expect(
        response?.headers.get(header.name),
        `${profile.profileId}/${fixture.id} ${header.name}`,
      ).toMatch(new RegExp(substitute(header.pattern, dynamic), "u"));
    }
    for (const expectedText of fixture.expected.bodyIncludes) {
      expect(responseBody, `${profile.profileId}/${fixture.id}`).toContain(
        substitute(expectedText, dynamic),
      );
    }
    const responseEtag = response?.headers.get("etag");
    if (responseEtag !== null && responseEtag !== undefined) {
      dynamic.etag = responseEtag;
    }
    const responseSyncToken = /<D:sync-token>([^<]+)<\/D:sync-token>/u
      .exec(responseBody)?.[1];
    if (responseSyncToken !== undefined) dynamic.syncToken = responseSyncToken;
  }

  expect(bookings.create).toHaveBeenCalledTimes(1);
  expect(bookings.reschedule).toHaveBeenCalledTimes(1);
  expect(bookings.cancel).toHaveBeenCalledTimes(1);
}

describe("reviewed CalDAV client profile fixtures", () => {
  test("pin exact targets, provenance, normalized requests, and expectations", () => {
    const manifest = loadManifest();

    expect(manifest.reviewDate).toBe("2026-07-26");
    expect(manifest.profiles.map((profile) => ({
      clientBuild: profile.clientBuild,
      clientName: profile.clientName,
      clientVersion: profile.clientVersion,
      platform: profile.platform,
      profileId: profile.profileId,
      standardsProbeOperations: profile.standardsProbeOperations,
    }))).toEqual([
      {
        clientBuild: "3036.4.14",
        clientName: "Apple Calendar",
        clientVersion: "16.0 (3036.4.14)",
        platform: "macOS 26.5.2 (25F84)",
        profileId: "apple-calendar",
        standardsProbeOperations: requiredOperations,
      },
      {
        clientBuild: null,
        clientName: "Thunderbird",
        clientVersion: "153.0",
        platform: "macOS 26.5.2 (25F84)",
        profileId: "thunderbird",
        standardsProbeOperations: ["query"],
      },
      {
        clientBuild: "4.5.18-ose",
        clientName: "DAVx5",
        clientVersion: "4.5.18-ose",
        platform: "Android 17 / API 37 emulator, arm64-v8a",
        profileId: "davx5",
        standardsProbeOperations: [],
      },
    ]);
    expect(new Set(manifest.profiles.flatMap((profile) => (
      profile.requests.flatMap((request) => [
        request.headers["user-agent"],
        request.bodyFile,
      ])
    )).filter(Boolean)).size).toBeGreaterThan(manifest.profiles.length);
  });

  test("replays every reviewed profile through the shared DAV router", async () => {
    for (const profile of loadManifest().profiles) await replay(profile);
  });

  test("selects requested PROPFIND properties and reports unsupported properties", async () => {
    const profile = loadManifest().profiles.find(
      ({ profileId }) => profileId === "davx5",
    )!;
    const fixture = profile.requests.find(
      ({ id }) => id === "collection-list",
    )!;
    const bodies = record(JSON.parse(readFileSync(
      new URL(fixture.bodyFile!, fixtureRoot),
      "utf8",
    )), "DAVx5 request bodies");
    const dav = createDavRouter({
      authenticate: async () => authentication(),
      basePath: values.basePath,
      bookings: bookingOperations(),
      rateLimit: async () => true,
      store: createMemoryCalendarStore(),
    });
    const response = await dav.handle(new Request(
      `${origin}${values.collectionHref}`,
      {
        body: nonEmptyString(bodies[fixture.bodyKey!], fixture.id),
        headers: Object.fromEntries(Object.entries(fixture.headers).map(
          ([name, value]) => [name, substitute(value, values)],
        )),
        method: fixture.method,
      },
    ));
    const body = await response?.text() ?? "";

    expect(response?.status).toBe(207);
    expect(body).toContain("<D:supported-report-set>");
    expect(body).toContain("<C:max-resource-size");
    expect(body).toContain("<CS:getctag");
    expect(body).toContain("HTTP/1.1 404 Not Found");
    expect(body).not.toContain("<D:displayname>");
    expect(body).not.toContain("<C:supported-calendar-component-set>");
  });

  test("selects requested REPORT properties and reports unsupported properties", async () => {
    const profile = loadManifest().profiles.find(
      ({ profileId }) => profileId === "davx5",
    )!;
    const bodies = record(JSON.parse(readFileSync(
      new URL("davx5/request-bodies.json", fixtureRoot),
      "utf8",
    )), "DAVx5 request bodies");
    const dav = createDavRouter({
      authenticate: async () => authentication(),
      basePath: values.basePath,
      bookings: bookingOperations(),
      rateLimit: async () => true,
      store: createMemoryCalendarStore(),
    });
    const create = profile.requests.find(({ id }) => id === "object-create")!;
    const created = await dav.handle(new Request(
      `${origin}${values.objectHref}`,
      {
        body: nonEmptyString(bodies[create.bodyKey!], create.id),
        headers: Object.fromEntries(Object.entries(create.headers).map(
          ([name, value]) => [name, substitute(value, values)],
        )),
        method: create.method,
      },
    ));
    expect(created?.status).toBe(201);

    const query = profile.requests.find(({ id }) => id === "calendar-query")!;
    const queried = await dav.handle(new Request(
      `${origin}${values.collectionHref}`,
      {
        body: nonEmptyString(bodies[query.bodyKey!], query.id),
        headers: Object.fromEntries(Object.entries(query.headers).map(
          ([name, value]) => [name, substitute(value, values)],
        )),
        method: query.method,
      },
    ));
    const queryBody = await queried?.text() ?? "";
    expect(queried?.status).toBe(207);
    expect(queryBody).toContain("<D:getetag>");
    expect(queryBody).not.toContain("<D:getcontenttype>");
    expect(queryBody).not.toContain("<C:calendar-data>");

    const multiget = profile.requests.find(
      ({ id }) => id === "calendar-multiget",
    )!;
    const selected = await dav.handle(new Request(
      `${origin}${values.collectionHref}`,
      {
        body: substitute(
          nonEmptyString(bodies[multiget.bodyKey!], multiget.id),
          values,
        ),
        headers: Object.fromEntries(Object.entries(multiget.headers).map(
          ([name, value]) => [name, substitute(value, values)],
        )),
        method: multiget.method,
      },
    ));
    const multigetBody = await selected?.text() ?? "";
    expect(selected?.status).toBe(207);
    expect(multigetBody).toContain("<D:getcontenttype>");
    expect(multigetBody).toContain("<D:getetag>");
    expect(multigetBody).toContain("<C:calendar-data>");
    expect(multigetBody).toContain("<C:schedule-tag/>");
    expect(multigetBody).toContain("HTTP/1.1 404 Not Found");
  });
});
