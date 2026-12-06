import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const executeFile = promisify(execFile);
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixtureRoot = resolve(
  repositoryRoot,
  "packages/caldav/test/fixtures/client-profiles",
);
const evidenceFileName = "caldav-profile-acceptance.json";
const stableUid = "profile-booking@example.invalid";
const reviewedProfileInstants = Object.freeze([
  Object.freeze({
    compact: "20260801T090000Z",
    iso: "2026-08-01T09:00:00.000Z",
  }),
  Object.freeze({
    compact: "20260801T100000Z",
    iso: "2026-08-01T10:00:00.000Z",
  }),
  Object.freeze({
    compact: "20260801T110000Z",
    iso: "2026-08-01T11:00:00.000Z",
  }),
  Object.freeze({
    compact: "20260801T120000Z",
    iso: "2026-08-01T12:00:00.000Z",
  }),
]);

export function createProfileRuntimeInstants(reference = new Date()) {
  if (!(reference instanceof Date) || !Number.isFinite(reference.getTime())) {
    throw new TypeError("CalDAV profile runtime reference must be a valid date.");
  }
  const runtimeYear = reference.getUTCFullYear() + 1;
  if (runtimeYear > 9999) {
    throw new RangeError("CalDAV profile runtime year exceeds iCalendar limits.");
  }
  const year = String(runtimeYear).padStart(4, "0");
  return Object.freeze(reviewedProfileInstants.map((reviewed) => Object.freeze({
    reviewedCompact: reviewed.compact,
    reviewedIso: reviewed.iso,
    runtimeCompact: `${year}${reviewed.compact.slice(4)}`,
    runtimeIso: `${year}${reviewed.iso.slice(4)}`,
  })));
}

function replaceProfileInstants(value, instants, fromPrefix, toPrefix) {
  if (typeof value !== "string" || !Array.isArray(instants)) {
    throw new TypeError("CalDAV profile instant replacement is invalid.");
  }
  return instants.reduce((result, instant) => (
    result
      .replaceAll(instant[`${fromPrefix}Compact`], instant[`${toPrefix}Compact`])
      .replaceAll(instant[`${fromPrefix}Iso`], instant[`${toPrefix}Iso`])
  ), value);
}

export function renderProfileRuntimeInstants(value, instants) {
  return replaceProfileInstants(value, instants, "reviewed", "runtime");
}

export function normalizeProfileRuntimeInstants(value, instants) {
  return replaceProfileInstants(value, instants, "runtime", "reviewed");
}

function testingApi() {
  return import("../packages/testing/dist/index.js");
}

export function parseCalDavProfileArguments(arguments_) {
  if (arguments_.length === 0) {
    return Object.freeze({ mode: "script-owned" });
  }
  if (
    arguments_.length !== 2
    || arguments_[0] !== "--evidence-dir"
    || typeof arguments_[1] !== "string"
    || !isAbsolute(arguments_[1])
  ) {
    throw new TypeError(
      "Usage: node tests/stage-4-2-caldav-profile-acceptance.mjs --evidence-dir <absolute-directory>",
    );
  }
  const evidenceDirectory = resolve(arguments_[1]);
  const relation = relative(repositoryRoot, evidenceDirectory);
  if (relation === "" || (!relation.startsWith("..") && !isAbsolute(relation))) {
    throw new TypeError("CalDAV profile evidence directory must be outside the repository.");
  }
  return Object.freeze({ evidenceDirectory, mode: "explicit" });
}

async function sourceCommit(environment) {
  const configured = environment.RESERBASE_STAGE4_2_COMMIT;
  const commit = typeof configured === "string"
    ? configured
    : (await executeFile("git", ["rev-parse", "HEAD"], {
        cwd: repositoryRoot,
      })).stdout.trim();
  if (!/^[a-f0-9]{40}$/u.test(commit)) {
    throw new TypeError("Stage 4.2 source commit is invalid.");
  }
  return commit;
}

async function loadProfiles(api) {
  const manifest = JSON.parse(await readFile(
    resolve(fixtureRoot, "manifest.json"),
    "utf8",
  ));
  const requestBodies = Object.fromEntries(await Promise.all(
    api.STAGE_4_2_CALDAV_CLIENT_PROFILE_IDS.map(async (profileId) => [
      profileId,
      JSON.parse(await readFile(
        resolve(fixtureRoot, profileId, "request-bodies.json"),
        "utf8",
      )),
    ]),
  ));
  return api.assertStage42CalDavClientProfiles({ manifest, requestBodies });
}

async function reservePort() {
  const server = createNetServer();
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  await new Promise((resolveClose, reject) => server.close((error) => (
    error === undefined ? resolveClose() : reject(error)
  )));
  if (address === null || typeof address === "string") {
    throw new Error("Temporary CalDAV port reservation failed.");
  }
  return address.port;
}

async function seedDatabase({
  credentialProtectionKey,
  databasePath,
  profileId,
  profileInstants,
  publicOrigin,
}) {
  const [auth, core, persistence, typeorm] = await Promise.all([
    import("../packages/auth/dist/index.js"),
    import("../packages/core/dist/index.js"),
    import("../packages/typeorm/dist/index.js"),
    import("../packages/typeorm/node_modules/typeorm/index.mjs"),
  ]);
  const namespace = persistence.createDatabaseNamespace({ dialect: "sqlite" });
  const configuration = persistence.createReserbaseDataSourceConfiguration(namespace);
  const dataSource = new typeorm.DataSource({
    type: "better-sqlite3",
    database: databasePath,
    entities: [...configuration.entities],
    migrations: [...configuration.migrations],
    synchronize: false,
  });
  await dataSource.initialize();
  try {
    await dataSource.runMigrations();
    const organizationId = `stage-4-2-${profileId}`;
    const principalId = `profile-${profileId}`;
    const context = core.requireOrganizationContext({
      locale: "en",
      organizationId,
      permissions: [
        { permissionId: "reserbase.booking.create" },
        { permissionId: "reserbase.booking.manage" },
      ],
      principal: { kind: "principal", principalId },
      requestId: `stage-4-2-${profileId}-seed`,
      timeZone: "UTC",
    });
    const tenancy = persistence.createTypeOrmTenancyRepositories(dataSource);
    await tenancy.systemOrganizations.insert({
      displayName: `${profileId} profile organization`,
      organizationId,
      state: "ACTIVE",
    });
    await dataSource.getRepository("ReserbasePrincipal").insert({
      kind: "principal",
      principalId,
    });
    await tenancy.scopeHierarchy.createScope(context, {
      displayName: `${profileId} profile location`,
      kind: "LOCATION",
      parentScopeNodeId: null,
      scopeNodeId: "profile-location",
      state: "ACTIVE",
    });
    await tenancy.memberships.insert(context, {
      assignedScopeNodeIds: [],
      membershipId: "profile-membership",
      permissionIds: [
        "reserbase.booking.create",
        "reserbase.booking.manage",
      ],
      principalId,
      roles: ["CUSTOMER"],
      state: "ACTIVE",
    });
    await tenancy.services.insert(context, {
      displayName: "Profile service",
      serviceId: "profile-service",
      state: "ACTIVE",
    });
    await tenancy.serviceOfferings.insert(context, {
      displayName: "Profile offering",
      inventoryMode: "ON_DEMAND",
      ownership: { kind: "ORGANIZATION" },
      priceDefinition: null,
      scopeNodeId: "profile-location",
      serviceId: "profile-service",
      serviceOfferingId: "offering-1",
      state: "ACTIVE",
      visibility: "ORGANIZATION",
    });
    const [createStart, createEnd, updateStart, updateEnd] = profileInstants.map(({ runtimeIso }) => runtimeIso);
    const schedule = persistence.createTypeOrmScheduleRepository(dataSource);
    await schedule.replace(context, core.createScheduleOwnerReference({
      kind: "OFFERING",
      ownerId: "offering-1",
    }), core.createSchedule({
      bookingHorizonMinutes: 2 * 365 * 24 * 60,
      cleanupBufferMinutes: 0,
      duration: { kind: "FIXED", minutes: 60 },
      exceptions: [{
        localDate: createStart.slice(0, 10),
        intervals: [
          { startTime: createStart.slice(11, 16), endTime: createEnd.slice(11, 16) },
          { startTime: updateStart.slice(11, 16), endTime: updateEnd.slice(11, 16) },
        ],
      }],
      leadTimeMinutes: 0,
      rules: [],
      setupBufferMinutes: 0,
      startIncrementMinutes: 60,
      timeZone: "UTC",
    }));
    const credentials = auth.createExchangeCredentialService({
      audience: `${publicOrigin}/api/reserbase/v1`,
      credentialProtectionKey,
      dataSource,
      issuer: `${publicOrigin}/api/reserbase/auth`,
      permissionVersion: async () => 0,
      repository: persistence.createTypeOrmExchangeCredentialRepository(dataSource),
    });
    const issued = await credentials.createApplicationPassword({
      label: `${profileId} hermetic profile`,
      organizationId,
      principalId,
    });
    return Object.freeze({
      applicationPasswordId: issued.credential.applicationPasswordId,
      applicationPassword: issued.secret,
      organizationId,
      principalId,
      scopes: Object.freeze([...issued.credential.scopes]),
      secretFingerprint: createHash("sha256")
        .update(issued.secret)
        .digest("hex"),
    });
  } finally {
    await dataSource.destroy();
  }
}

async function startHost(port, environment, api, temporaryDirectory) {
  const origin = `http://127.0.0.1:${String(port)}`;
  const owned = await api.startOwnedProcess({
    args: [
      "--dir",
      "apps/reference-next",
      "start",
      "--hostname",
      "127.0.0.1",
      "--port",
      String(port),
    ],
    command: "pnpm",
    cwd: repositoryRoot,
    environment: {
      ...process.env,
      ...environment,
      NEXT_TELEMETRY_DISABLED: "1",
    },
    listenerPaths: [origin],
    processSignalHandling: "caller",
    temporaryPaths: [temporaryDirectory],
  });
  return Object.freeze({
    close: () => owned.close(),
    origin,
    owned,
  });
}

async function waitForHealth(host) {
  await host.owned.waitUntilReady(async (signal) => {
    try {
      const response = await fetch(`${host.origin}/api/reserbase/health/live`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(1_000)]),
      });
      await response.body?.cancel();
      return response.ok;
    } catch (error) {
      if (signal.aborted) throw error;
      return false;
    }
  }, {
    description: "optimized reference host health",
    pollIntervalMs: 100,
    timeoutMs: 10_000,
  });
}

async function inspectDatabase(databasePath, profileInstants) {
  const [persistence, typeorm] = await Promise.all([
    import("../packages/typeorm/dist/index.js"),
    import("../packages/typeorm/node_modules/typeorm/index.mjs"),
  ]);
  const configuration = persistence.createReserbaseDataSourceConfiguration(
    persistence.createDatabaseNamespace({ dialect: "sqlite" }),
  );
  const dataSource = new typeorm.DataSource({
    type: "better-sqlite3",
    database: databasePath,
    entities: [...configuration.entities],
    migrations: [...configuration.migrations],
    synchronize: false,
  });
  await dataSource.initialize();
  try {
    const bookings = await dataSource.getRepository("ReserbaseBooking").find();
    const objects = await dataSource.getRepository("ReserbaseCalendarObject").find();
    const changes = await dataSource.getRepository("ReserbaseCalendarSyncChange").find({
      order: { sequence: "ASC" },
    });
    if (bookings.length > 1 || objects.length > 1) {
      throw new Error("CalDAV profile database contains duplicate booking or object state.");
    }
    const booking = bookings[0];
    const calendarObject = objects[0];
    return Object.freeze({
      booking: booking === undefined ? null : Object.freeze({
        endAt: normalizeProfileRuntimeInstants(
          new Date(booking.endAt).toISOString(),
          profileInstants,
        ),
        partySize: booking.partySize,
        serviceOfferingId: booking.serviceOfferingId,
        startAt: normalizeProfileRuntimeInstants(
          new Date(booking.startAt).toISOString(),
          profileInstants,
        ),
        status: booking.status,
      }),
      calendarObject: calendarObject === undefined ? null : Object.freeze({
        content: normalizeProfileRuntimeInstants(
          calendarObject.content,
          profileInstants,
        ),
        etag: calendarObject.etag,
        sequence: calendarObject.sequence,
        uid: calendarObject.uid,
      }),
      syncChanges: Object.freeze(changes.map((change) => Object.freeze({
        deleted: change.deleted,
        etag: change.etag,
        sequence: change.sequence,
      }))),
    });
  } finally {
    await dataSource.destroy();
  }
}

function replaceTemplates(value, templates) {
  let result = value;
  for (const [name, replacement] of Object.entries(templates)) {
    result = result.replaceAll(`{{${name}}}`, replacement);
  }
  if (/\{\{[^}]+\}\}/u.test(result)) {
    throw new Error(`Unresolved CalDAV profile template: ${result}`);
  }
  return result;
}

function responseSyncToken(body) {
  return /<(?:[A-Za-z][\w.-]*:)?sync-token(?:\s[^>]*)?>([^<]+)</u
    .exec(body)?.[1];
}

function assertResponse(request, response, body, templates) {
  if (response.status !== request.status) {
    throw new Error(
      `${request.id} returned ${String(response.status)}, expected ${String(request.status)}.`,
    );
  }
  for (const assertion of request.responseHeaders) {
    const value = response.headers.get(assertion.name);
    const pattern = replaceTemplates(assertion.pattern, templates);
    const comparable = value !== null && assertion.name === "location"
      ? new URL(value, templates.origin).href
      : value;
    if (comparable === null || !new RegExp(pattern, "u").test(comparable)) {
      throw new Error(
        `${request.id} response header ${assertion.name} did not match `
          + `${JSON.stringify(pattern)}: ${JSON.stringify(value)}.`,
      );
    }
  }
  for (const expected of request.bodyIncludes) {
    const value = replaceTemplates(expected, templates);
    if (!body.includes(value)) {
      throw new Error(`${request.id} response body assertion did not match: ${value}`);
    }
  }
}

function normalizeObservedValue(value, templates, profileInstants) {
  const names = [
    "objectHref",
    "collectionHref",
    "principalHref",
    "homeHref",
    "basePath",
    "origin",
  ];
  return names.reduce((normalized, name) => {
    const actual = templates[name];
    return typeof actual === "string" && actual.length > 0
      ? normalized.replaceAll(actual, `{{${name}}}`)
      : normalized;
  }, normalizeProfileRuntimeInstants(value, profileInstants));
}

function observedResponse(request, response, body, templates, profileInstants) {
  return Object.freeze({
    body: normalizeObservedValue(body, templates, profileInstants),
    headers: Object.freeze(Object.fromEntries(request.responseHeaders.map(
      ({ name }) => {
        const raw = response.headers.get(name);
        if (raw === null) {
          throw new Error(`${request.id} response header ${name} is missing.`);
        }
        const comparable = name === "location"
          ? new URL(raw, templates.origin).href
          : raw;
        return [
          name,
          normalizeObservedValue(comparable, templates, profileInstants),
        ];
      },
    ))),
    status: response.status,
  });
}

async function prepareProfile(profile, directory) {
  const databasePath = join(directory, `${profile.profileId}.sqlite`);
  const port = await reservePort();
  const origin = `http://127.0.0.1:${String(port)}`;
  const credentialProtectionKey = randomBytes(32);
  const profileInstants = createProfileRuntimeInstants();
  const credentials = await seedDatabase({
    credentialProtectionKey,
    databasePath,
    profileId: profile.profileId,
    profileInstants,
    publicOrigin: origin,
  });
  return Object.freeze({
    credentialProtectionKey,
    credentials,
    databasePath,
    origin,
    port,
    profileInstants,
  });
}

async function runPreparedProfile(profile, setup, host, api) {
  const {
    credentials,
    databasePath,
    origin,
    profileInstants,
  } = setup;
  const credential = Buffer.from(
    `${credentials.organizationId}/${credentials.principalId}`
      + `:${credentials.applicationPassword}`,
  ).toString("base64");
  const templates = {
    basePath: "/reserbase/dav",
    collectionHref: `/reserbase/dav/calendars/${credentials.principalId}/bookings/`,
    credential,
    etag: "",
    homeHref: `/reserbase/dav/calendars/${credentials.principalId}/`,
    objectHref: `/reserbase/dav/calendars/${credentials.principalId}/bookings/profile-booking.ics`,
    origin,
    principalHref: `/reserbase/dav/principals/${credentials.principalId}/`,
    syncToken: "",
  };
  let createEtag;
  let updateEtag;
  const syncTokens = [];
  const requests = [];
  await waitForHealth(host);
  for (const request of profile.requests) {
    if (request.operation === "update") templates.etag = createEtag;
    if (request.operation === "delete") templates.etag = updateEtag;
    if (request.operation === "sync-update") templates.syncToken = syncTokens[0];
    if (request.operation === "sync-delete") templates.syncToken = syncTokens[1];
    const headers = Object.fromEntries(Object.entries(request.headers).map(
      ([name, value]) => [name, replaceTemplates(value, templates)],
    ));
    const body = request.body === null
      ? undefined
      : renderProfileRuntimeInstants(
          replaceTemplates(request.body, templates),
          profileInstants,
        );
    const path = replaceTemplates(request.path, templates);
    const response = await fetch(`${origin}${path}`, {
      body,
      headers,
      method: request.method,
      redirect: "manual",
    });
    const responseBody = await response.text();
    assertResponse(request, response, responseBody, templates);
    if (request.operation === "create") {
      createEtag = response.headers.get("etag") ?? undefined;
    } else if (request.operation === "update") {
      updateEtag = response.headers.get("etag") ?? undefined;
    }
    if (["sync-initial", "sync-update", "sync-delete"].includes(request.operation)) {
      const token = responseSyncToken(responseBody);
      if (token === undefined) throw new Error(`${request.id} sync token is missing.`);
      syncTokens.push(token);
    }
    requests.push(Object.freeze({
      id: request.id,
      method: request.method,
      operation: request.operation,
      path: request.path,
      requestDigest: request.requestDigest,
      response: observedResponse(
        request,
        response,
        responseBody,
        templates,
        profileInstants,
      ),
      state: await inspectDatabase(databasePath, profileInstants),
    }));
  }
  if (createEtag === undefined || updateEtag === undefined) {
    throw new Error("CalDAV profile create or update ETag is missing.");
  }
  const final = await inspectDatabase(databasePath, profileInstants);
  return Object.freeze({
    applicationPassword: Object.freeze({
      applicationPasswordId: credentials.applicationPasswordId,
      scopes: credentials.scopes,
      secretFingerprint: credentials.secretFingerprint,
    }),
    createEtag,
    finalState: Object.freeze({ ...final, stableUid }),
    profileDigest: profile.profileDigest,
    profileId: profile.profileId,
    requests: Object.freeze(requests),
    resultId: profile.resultId,
    syncTokens: Object.freeze(syncTokens),
    traceDigest: api.digestStage42CalDavTrace(requests),
    updateEtag,
  });
}

async function assertTemporaryDirectoryRemoved(directory) {
  await lstat(directory).then(
    () => { throw new Error(`Profile directory remained after cleanup: ${directory}`); },
    (error) => {
      if (error?.code !== "ENOENT") throw error;
    },
  );
}

function onceAsync(operation) {
  let execution;
  return () => {
    execution ??= Promise.resolve().then(operation);
    return execution;
  };
}

function createCalDavSignalCleanupOwner() {
  const cleanups = new Set();
  let interruptedBy;
  let signalCleanup;
  let subscribed = true;
  const unsubscribe = () => {
    if (!subscribed) return;
    subscribed = false;
    process.off("SIGINT", handleInterrupt);
    process.off("SIGTERM", handleTerminate);
  };
  const handleSignal = (signal) => {
    if (interruptedBy !== undefined) return;
    interruptedBy = signal;
    signalCleanup = (async () => {
      const diagnostics = [];
      while (cleanups.size > 0) {
        const current = [...cleanups].reverse();
        for (const cleanup of current) {
          cleanups.delete(cleanup);
          await cleanup().catch((error) => {
            diagnostics.push(
              error instanceof Error ? error.message : String(error),
            );
          });
        }
      }
      if (diagnostics.length > 0) {
        process.stderr.write(
          `CalDAV profile signal cleanup failed: ${[...new Set(diagnostics)].join("; ")}\n`,
        );
      }
    })().finally(() => {
      unsubscribe();
      if (process.platform === "win32") {
        process.exit(signal === "SIGINT" ? 130 : 143);
      } else {
        process.kill(process.pid, signal);
      }
    });
  };
  function handleInterrupt() {
    handleSignal("SIGINT");
  }
  function handleTerminate() {
    handleSignal("SIGTERM");
  }
  process.on("SIGINT", handleInterrupt);
  process.on("SIGTERM", handleTerminate);
  return Object.freeze({
    async checkpoint() {
      if (signalCleanup !== undefined) {
        await signalCleanup;
        await new Promise(() => undefined);
      }
    },
    dispose() {
      if (interruptedBy === undefined) unsubscribe();
    },
    register(cleanup) {
      cleanups.add(cleanup);
      let registered = true;
      return () => {
        if (!registered) return;
        registered = false;
        cleanups.delete(cleanup);
      };
    },
  });
}

export async function runCalDavProfileLifecycle({
  dependencies,
  signalOwner,
  usingCleanup,
}) {
  const ownsSignalOwner = signalOwner === undefined;
  const activeSignalOwner = signalOwner ?? createCalDavSignalCleanupOwner();
  let directory;
  let directoryCreation;
  let host;
  let hostStart;
  let hostClosed = false;
  let temporaryDirectoryRemoved = false;
  const closeHost = onceAsync(async () => {
    await hostStart?.catch(() => undefined);
    if (host !== undefined) {
      await host.close();
      hostClosed = true;
    }
  });
  const removeTemporaryDirectory = onceAsync(async () => {
    await directoryCreation?.catch(() => undefined);
    if (directory !== undefined) {
      await dependencies.removeTemporaryDirectory(directory);
      temporaryDirectoryRemoved = true;
    }
  });
  const assertRemoved = onceAsync(async () => {
    await directoryCreation?.catch(() => undefined);
    if (directory !== undefined) {
      await dependencies.assertTemporaryDirectoryRemoved(directory);
    }
  });
  const cleanupResources = () => usingCleanup(async () => undefined, [
    closeHost,
    removeTemporaryDirectory,
    assertRemoved,
  ]);
  const unregisterCleanup = activeSignalOwner.register(cleanupResources);
  try {
    const result = await usingCleanup(async () => {
      directoryCreation = Promise.resolve(
        dependencies.createTemporaryDirectory(),
      ).then((createdDirectory) => {
        directory = createdDirectory;
        return createdDirectory;
      });
      directory = await directoryCreation;
      await activeSignalOwner.checkpoint();
      const setup = await dependencies.prepare(directory);
      await activeSignalOwner.checkpoint();
      hostStart = Promise.resolve(
        dependencies.startHost(setup, directory),
      ).then((startedHost) => {
        host = startedHost;
        return startedHost;
      });
      host = await hostStart;
      await activeSignalOwner.checkpoint();
      return dependencies.run(setup, host, directory);
    }, [
      closeHost,
      removeTemporaryDirectory,
      assertRemoved,
    ]);
    return Object.freeze({
      cleanup: Object.freeze({ hostClosed, temporaryDirectoryRemoved }),
      result,
    });
  } finally {
    unregisterCleanup();
    if (ownsSignalOwner) activeSignalOwner.dispose();
  }
}

async function exerciseProfile(profile, api, signalOwner) {
  const lifecycle = await runCalDavProfileLifecycle({
    dependencies: {
      assertTemporaryDirectoryRemoved,
      createTemporaryDirectory: () => mkdtemp(
        join(tmpdir(), `reserbase-stage-4-2-${profile.profileId}-`),
      ),
      prepare: (directory) => prepareProfile(profile, directory),
      removeTemporaryDirectory: (directory) => rm(directory, {
        force: true,
        recursive: true,
      }),
      run: (setup, host) => runPreparedProfile(profile, setup, host, api),
      startHost: (setup, directory) => startHost(setup.port, {
        RESERBASE_CREDENTIAL_PROTECTION_KEY:
          setup.credentialProtectionKey.toString("base64url"),
        RESERBASE_DATABASE_PATH: setup.databasePath,
        RESERBASE_PUBLIC_ORIGIN: setup.origin,
      }, api, directory),
    },
    signalOwner,
    usingCleanup: api.usingCleanup,
  });
  return Object.freeze({ ...lifecycle.result, cleanup: lifecycle.cleanup });
}

export async function runCalDavProfileAcceptance({
  evidenceDirectory,
  environment = process.env,
  output = process.stdout,
  signalOwner,
}) {
  const ownsSignalOwner = signalOwner === undefined;
  const activeSignalOwner = signalOwner ?? createCalDavSignalCleanupOwner();
  let evidenceDirectoryCreated = false;
  try {
    const commit = await sourceCommit(environment);
    await activeSignalOwner.checkpoint();
    const api = await testingApi();
    const profiles = await loadProfiles(api);
    await activeSignalOwner.checkpoint();
    await mkdir(evidenceDirectory, { recursive: false });
    evidenceDirectoryCreated = true;
    const profileResults = [];
    for (const profile of profiles) {
      await activeSignalOwner.checkpoint();
      profileResults.push(await exerciseProfile(profile, api, activeSignalOwner));
    }
    await activeSignalOwner.checkpoint();
    const evidence = api.assertStage42CalDavProfileEvidence({
      profileResults,
      schemaVersion: 1,
      sourceCommit: commit,
    }, {
      expectedCommit: commit,
      profiles,
    });
    await writeFile(
      join(evidenceDirectory, evidenceFileName),
      `${JSON.stringify(evidence, null, 2)}\n`,
      { flag: "wx" },
    );
    const result = Object.freeze({
      caseId: "M4.2-T04-CALDAV-CLIENT-PROFILES",
      profileResultIds: Object.freeze(evidence.profileResults.map(
        ({ resultId }) => resultId,
      )),
      sourceCommit: commit,
      status: "pass",
    });
    output.write(`${JSON.stringify(result)}\n`);
    return Object.freeze({ evidence, result });
  } catch (error) {
    if (evidenceDirectoryCreated) {
      await rm(evidenceDirectory, { force: true, recursive: true }).catch(
        (cleanupError) => {
          if (error instanceof Error) {
            error.cleanupDiagnostics = Object.freeze([
              ...(error.cleanupDiagnostics ?? []),
              cleanupError instanceof Error
                ? cleanupError.message
                : String(cleanupError),
            ]);
          }
        },
      );
    }
    throw error;
  } finally {
    if (ownsSignalOwner) activeSignalOwner.dispose();
  }
}

async function runScriptOwnedAcceptance() {
  const signalOwner = createCalDavSignalCleanupOwner();
  let root;
  let rootCreation;
  let primary;
  let result;
  const cleanupRoot = onceAsync(async () => {
    await rootCreation?.catch(() => undefined);
    if (root !== undefined) {
      await rm(root, { force: true, recursive: true });
      await assertTemporaryDirectoryRemoved(root);
    }
  });
  const unregisterCleanup = signalOwner.register(cleanupRoot);
  try {
    rootCreation = Promise.resolve(mkdtemp(
      join(tmpdir(), "reserbase-stage-4-2-profile-script-"),
    )).then((createdRoot) => {
      root = createdRoot;
      return createdRoot;
    });
    root = await rootCreation;
    await signalOwner.checkpoint();
    result = await runCalDavProfileAcceptance({
      evidenceDirectory: join(root, "evidence"),
      signalOwner,
    });
  } catch (error) {
    primary = error instanceof Error ? error : new Error(String(error));
  }
  try {
    await cleanupRoot();
  } catch (cleanupError) {
    if (primary === undefined) throw cleanupError;
    primary.cleanupDiagnostics = Object.freeze([
      ...(primary.cleanupDiagnostics ?? []),
      cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
    ]);
  } finally {
    unregisterCleanup();
    signalOwner.dispose();
  }
  if (primary !== undefined) throw primary;
  return result;
}

async function isMainEntry() {
  if (process.argv[1] === undefined) return false;
  try {
    const [argumentPath, modulePath] = await Promise.all([
      realpath(resolve(process.argv[1])),
      realpath(fileURLToPath(import.meta.url)),
    ]);
    return argumentPath === modulePath;
  } catch {
    return false;
  }
}

if (await isMainEntry()) {
  const arguments_ = parseCalDavProfileArguments(process.argv.slice(2));
  const execution = arguments_.mode === "explicit"
    ? runCalDavProfileAcceptance({
        evidenceDirectory: arguments_.evidenceDirectory,
      })
    : runScriptOwnedAcceptance();
  execution.catch((error) => {
    process.stderr.write([
      error instanceof Error ? error.message : String(error),
      ...(error?.cleanupDiagnostics ?? []),
    ].join("\n") + "\n");
    process.exitCode = 1;
  });
}
