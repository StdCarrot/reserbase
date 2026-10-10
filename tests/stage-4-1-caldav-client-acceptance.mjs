import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import {
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const reviewedManifestPath = join(
  repositoryRoot,
  "packages/caldav/test/fixtures/client-profiles/manifest.json",
);
const profileIds = Object.freeze([
  "apple-calendar",
  "thunderbird",
  "davx5",
]);
const operationIds = Object.freeze([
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
]);
const expectedMethods = Object.freeze({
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
});
const expectedPaths = Object.freeze({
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
});
const expectedStatuses = Object.freeze({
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
});

export function parseCalDavAcceptanceArguments(arguments_) {
  const values = new Map();
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (argument === "--self-test") {
      if (values.has("self-test")) {
        throw new TypeError("Duplicate argument: --self-test");
      }
      values.set("self-test", "1");
      continue;
    }
    if (argument === "--signal-ownership-self-test") {
      const value = arguments_[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new TypeError("Missing value for --signal-ownership-self-test");
      }
      if (values.has("signal-ownership-self-test")) {
        throw new TypeError("Duplicate argument: --signal-ownership-self-test");
      }
      values.set("signal-ownership-self-test", value);
      index += 1;
      continue;
    }
    if (!argument?.startsWith("--")) {
      throw new TypeError(`Unknown argument: ${String(argument)}`);
    }
    const value = arguments_[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new TypeError(`Missing value for ${argument}`);
    }
    const name = argument.slice(2);
    if (values.has(name)) throw new TypeError(`Duplicate argument: ${argument}`);
    values.set(name, value);
    index += 1;
  }
  if (values.has("self-test")) {
    if (values.size !== 1) {
      throw new TypeError("--self-test is an exclusive runner mode.");
    }
    return values;
  }
  if (values.has("signal-ownership-self-test")) {
    if (values.size !== 1) {
      throw new TypeError(
        "--signal-ownership-self-test is an exclusive internal runner mode.",
      );
    }
    return values;
  }
  const actualClientArguments = new Set(["adb-serial", "output-dir", "profile"]);
  const unknown = [...values.keys()].find((name) => !actualClientArguments.has(name));
  if (unknown !== undefined) throw new TypeError(`Unknown argument: --${unknown}`);
  if (!values.has("profile")) {
    throw new TypeError("Actual-client mode requires --profile.");
  }
  if (!values.has("output-dir")) {
    throw new TypeError("Actual-client mode requires --output-dir.");
  }
  return values;
}

function run(command, arguments_, options = {}) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, arguments_, {
      cwd: repositoryRoot,
      env: { ...process.env, ...options.environment },
      stdio: options.capture === true ? "pipe" : "inherit",
    });
    let output = "";
    if (child.stdout !== null) child.stdout.on("data", (chunk) => { output += chunk; });
    if (child.stderr !== null) child.stderr.on("data", (chunk) => { output += chunk; });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolveRun(output);
      else reject(new Error(
        `${command} exited with code ${String(code)} and signal ${String(signal)}.`,
      ));
    });
  });
}

async function testingApi() {
  return import("../packages/testing/dist/index.js");
}

async function reviewedTargets() {
  const manifest = JSON.parse(await readFile(reviewedManifestPath, "utf8"));
  if (!Array.isArray(manifest?.profiles) || manifest.profiles.length !== 3) {
    throw new TypeError("Reviewed CalDAV profile manifest is invalid.");
  }
  return Object.freeze(manifest.profiles.map((profile) => {
    if (
      !profileIds.includes(profile?.profileId)
      || typeof profile.clientVersion !== "string"
      || typeof profile.platform !== "string"
    ) throw new TypeError("Reviewed CalDAV profile target is invalid.");
    return Object.freeze({
      clientVersion: profile.clientVersion,
      platform: profile.platform,
      profileId: profile.profileId,
    });
  }));
}

function traceForSelfTest() {
  const requestSamples = Object.freeze({
    discovery: Object.freeze({ body: "", headers: {}, path: "/reserbase/dav" }),
    principal: Object.freeze({
      body: "",
      headers: {},
      path: "/reserbase/dav/principals/self/",
    }),
    "home-set": Object.freeze({
      body: "",
      headers: { depth: "1" },
      path: "/reserbase/dav/calendars/self/",
    }),
    "collection-list": Object.freeze({
      body: "",
      headers: { depth: "1" },
      path: "/reserbase/dav/calendars/self/bookings/",
    }),
    "calendar-query": Object.freeze({
      body: '<C:calendar-query xmlns:C="urn:ietf:params:xml:ns:caldav"/>',
      headers: {},
      path: "/reserbase/dav/calendars/self/bookings/",
    }),
    "calendar-multiget": Object.freeze({
      body: '<C:calendar-multiget xmlns:C="urn:ietf:params:xml:ns:caldav"/>',
      headers: {},
      path: "/reserbase/dav/calendars/self/bookings/",
    }),
    sync: Object.freeze({
      body: '<D:sync-collection xmlns:D="DAV:"/>',
      headers: {},
      path: "/reserbase/dav/calendars/self/bookings/",
    }),
    create: Object.freeze({
      body: "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n",
      headers: { "if-none-match": "*" },
      path: "/reserbase/dav/calendars/self/bookings/self-test.ics",
    }),
    update: Object.freeze({
      body: "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n",
      headers: { "if-match": '"self-test"' },
      path: "/reserbase/dav/calendars/self/bookings/self-test.ics",
    }),
    delete: Object.freeze({
      body: "",
      headers: { "if-match": '"self-test"' },
      path: "/reserbase/dav/calendars/self/bookings/self-test.ics",
    }),
  });
  return operationIds.map((operation, index) => {
    const request = requestSamples[operation];
    const classified = classify(
      expectedMethods[operation],
      request.path,
      new Headers(request.headers),
      request.body,
    );
    if (classified !== operation) {
      throw new Error(`CalDAV self-test misclassified ${operation}.`);
    }
    return Object.freeze({
      method: expectedMethods[operation],
      operation,
      pathShape: expectedPaths[operation],
      sequence: index + 1,
      status: expectedStatuses[operation],
    });
  });
}

async function writeResultBundle({
  commit,
  directory,
  finalBookingState,
  finishedAt,
  profile,
  startedAt,
  trace,
}) {
  const traceFile = `${profile.profileId}.trace.json`;
  const resultFile = `${profile.profileId}.result.json`;
  const traceBytes = `${JSON.stringify(trace, null, 2)}\n`;
  let requiredIndex = 0;
  const completed = new Set();
  for (const entry of trace) {
    const required = operationIds[requiredIndex];
    if (
      entry.operation === required
      && entry.status === expectedStatuses[required]
    ) {
      completed.add(required);
      requiredIndex += 1;
    }
  }
  const operationResults = operationIds.map((operation) => ({
    operation,
    status: completed.has(operation) ? "pass" : "fail",
  }));
  const overall = requiredIndex === operationIds.length
    && finalBookingState.matches === true
    ? "pass"
    : "fail";
  const result = {
    clientVersion: profile.clientVersion,
    commit,
    finalBookingState,
    finishedAt,
    operations: operationResults,
    overall,
    platform: profile.platform,
    profileId: profile.profileId,
    schemaVersion: 1,
    startedAt,
    traceFile,
    traceSha256: createHash("sha256").update(traceBytes).digest("hex"),
  };
  await writeFile(join(directory, traceFile), traceBytes, { flag: "wx" });
  await writeFile(
    join(directory, resultFile),
    `${JSON.stringify(result, null, 2)}\n`,
    { flag: "wx" },
  );
  return result;
}

async function aggregateIfComplete(directory, commit, targets, validate) {
  const references = [];
  for (const { profileId } of targets) {
    const resultFile = `${profileId}.result.json`;
    try {
      const result = JSON.parse(await readFile(join(directory, resultFile), "utf8"));
      if (result.commit !== commit || result.overall !== "pass") return undefined;
      references.push({ profileId, resultFile });
    } catch {
      return undefined;
    }
  }
  const manifestPath = join(directory, "manifest.json");
  await writeFile(manifestPath, `${JSON.stringify({
    commit,
    results: references,
    schemaVersion: 1,
  }, null, 2)}\n`, { flag: "wx" });
  return validate({
    expectedCommit: commit,
    expectedProfiles: targets,
    manifestPath,
  });
}

async function selfTest() {
  await run("pnpm", ["--filter", "@reserbase/reference-next", "build"]);
  const [{ validateStage41CalDavClientEvidence }, targets] = await Promise.all([
    testingApi(),
    reviewedTargets(),
  ]);
  const directory = await mkdtemp(join(tmpdir(), "reserbase-stage-4-1-self-test-"));
  const commit = "1234567890abcdef1234567890abcdef12345678";
  try {
    const lifecycle = await exerciseRunnerLifecycle(directory);
    for (const profile of targets) {
      await writeResultBundle({
        commit,
        directory,
        finalBookingState: lifecycle.finalBookingState,
        finishedAt: "2026-07-26T01:02:03.000Z",
        profile,
        startedAt: "2026-07-26T01:01:03.000Z",
        trace: lifecycle.trace,
      });
    }
    const validated = await aggregateIfComplete(
      directory,
      commit,
      targets,
      validateStage41CalDavClientEvidence,
    );
    if (validated?.results.length !== 3) {
      throw new Error("CalDAV client acceptance self-test did not validate.");
    }
    console.log(JSON.stringify({
      caseId: "M4.1-T04-CALDAV-CLIENT-RUNNER-SELF-TEST",
      profiles: validated.results.map(({ profileId }) => profileId),
      status: "pass",
    }));
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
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

async function seedDatabase(databasePath, credentialProtectionKey, publicOrigin) {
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
    const organizationId = "stage-4-1-client-organization";
    const principalId = "stage-4-1-client-principal";
    const context = core.requireOrganizationContext({
      locale: "en",
      organizationId,
      permissions: [
        { permissionId: "reserbase.booking.create" },
        { permissionId: "reserbase.booking.manage" },
      ],
      principal: { kind: "principal", principalId },
      requestId: "stage-4-1-client-seed",
      timeZone: "UTC",
    });
    const tenancy = persistence.createTypeOrmTenancyRepositories(dataSource);
    await tenancy.systemOrganizations.insert({
      displayName: "Stage 4.1 client organization",
      organizationId,
      state: "ACTIVE",
    });
    await dataSource.getRepository("ReserbasePrincipal").insert({
      kind: "principal",
      principalId,
    });
    await tenancy.scopeHierarchy.createScope(context, {
      displayName: "Client calendar location",
      kind: "LOCATION",
      parentScopeNodeId: null,
      scopeNodeId: "stage-4-1-client-location",
      state: "ACTIVE",
    });
    await tenancy.memberships.insert(context, {
      assignedScopeNodeIds: [],
      membershipId: "stage-4-1-client-membership",
      permissionIds: [
        "reserbase.booking.create",
        "reserbase.booking.manage",
      ],
      principalId,
      roles: ["CUSTOMER"],
      state: "ACTIVE",
    });
    await tenancy.services.insert(context, {
      displayName: "Client calendar service",
      serviceId: "stage-4-1-client-service",
      state: "ACTIVE",
    });
    await tenancy.serviceOfferings.insert(context, {
      displayName: "Client calendar offering",
      inventoryMode: "ON_DEMAND",
      ownership: { kind: "ORGANIZATION" },
      priceDefinition: null,
      scopeNodeId: "stage-4-1-client-location",
      serviceId: "stage-4-1-client-service",
      serviceOfferingId: "stage-4-1-client-offering",
      state: "ACTIVE",
      visibility: "ORGANIZATION",
    });
    const credentials = auth.createExchangeCredentialService({
      audience: `${publicOrigin}/api/reserbase/v1`,
      credentialProtectionKey,
      dataSource,
      issuer: `${publicOrigin}/api/reserbase/auth`,
      permissionVersion: async () => 0,
      repository: persistence.createTypeOrmExchangeCredentialRepository(dataSource),
    });
    const issued = await credentials.createApplicationPassword({
      label: "Stage 4.1 actual client",
      organizationId,
      principalId,
    });
    return {
      applicationPassword: issued.secret,
      organizationId,
      principalId,
    };
  } finally {
    await dataSource.destroy();
  }
}

function classify(method, pathname, headers, body) {
  if (method === "PROPFIND" && pathname === "/reserbase/dav") {
    return "discovery";
  }
  if (method === "PROPFIND" && /^\/reserbase\/dav\/principals\/[^/]+\/$/u.test(pathname)) {
    return "principal";
  }
  if (method === "PROPFIND" && /^\/reserbase\/dav\/calendars\/[^/]+\/$/u.test(pathname)) {
    return "home-set";
  }
  if (
    method === "PROPFIND"
    && /^\/reserbase\/dav\/calendars\/[^/]+\/bookings\/$/u.test(pathname)
  ) {
    return "collection-list";
  }
  if (method === "REPORT") {
    if (/<(?:[A-Za-z][\w.-]*:)?calendar-query\b/u.test(body)) return "calendar-query";
    if (/<(?:[A-Za-z][\w.-]*:)?calendar-multiget\b/u.test(body)) return "calendar-multiget";
    if (/<(?:[A-Za-z][\w.-]*:)?sync-collection\b/u.test(body)) return "sync";
  }
  if (method === "PUT") {
    if (headers.get("if-none-match") === "*") return "create";
    if (headers.has("if-match")) return "update";
  }
  if (method === "DELETE") return "delete";
  return undefined;
}

async function startProxy(port, upstreamOrigin, trace) {
  const server = createHttpServer(async (incoming, outgoing) => {
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of incoming) {
        size += chunk.length;
        if (size > 2_097_152) throw new Error("CalDAV request body is too large.");
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      const incomingUrl = new URL(incoming.url ?? "/", `http://${incoming.headers.host}`);
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (
          value !== undefined
          && !["connection", "content-length", "host", "transfer-encoding"].includes(name)
        ) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
      }
      headers.set("accept-encoding", "identity");
      const method = incoming.method ?? "GET";
      const response = await fetch(`${upstreamOrigin}${incomingUrl.pathname}${incomingUrl.search}`, {
        body: method === "GET" || method === "HEAD" ? undefined : body,
        headers,
        method,
        redirect: "manual",
      });
      const operation = classify(method, incomingUrl.pathname, headers, body.toString("utf8"));
      if (operation !== undefined) {
        trace.push(Object.freeze({
          method: expectedMethods[operation],
          operation,
          pathShape: expectedPaths[operation],
          sequence: trace.length + 1,
          status: response.status,
        }));
      }
      outgoing.statusCode = response.status;
      for (const [name, value] of response.headers) {
        if (!["content-encoding", "content-length", "transfer-encoding"].includes(name)) {
          outgoing.setHeader(
            name,
            name === "location" ? value.replace(upstreamOrigin, `http://127.0.0.1:${port}`) : value,
          );
        }
      }
      outgoing.end(Buffer.from(await response.arrayBuffer()));
    } catch {
      outgoing.statusCode = 502;
      outgoing.end();
    }
  });
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolveListen);
  });
  return server;
}

async function startHost(port, environment, processSignalHandling = "managed") {
  const { startOwnedProcess } = await testingApi();
  const origin = `http://127.0.0.1:${String(port)}`;
  const owned = await startOwnedProcess({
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
    processSignalHandling,
  });
  return {
    owned,
    output: () => `${owned.stdout}\n${owned.stderr}`,
  };
}

async function waitForHealth(origin, host) {
  await host.owned.waitUntilReady(async (signal) => {
    try {
      const response = await fetch(`${origin}/api/reserbase/health`, {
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

async function inspectDatabase(databasePath) {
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
    const calendarObjectCount = await dataSource
      .getRepository("ReserbaseCalendarObject").count();
    const tombstonePresent = await dataSource
      .getRepository("ReserbaseCalendarSyncChange").existsBy({ deleted: true });
    const status = bookings.length === 1 ? bookings[0].status : "INVALID";
    return {
      bookingCount: bookings.length,
      calendarObjectCount,
      matches: bookings.length === 1
        && status === "CANCELLED"
        && calendarObjectCount === 0
        && tombstonePresent,
      status,
      tombstonePresent,
    };
  } finally {
    await dataSource.destroy();
  }
}

function calendarInstant(value) {
  return value.toISOString().replaceAll(/[-:]/gu, "").replace(".000", "");
}

async function exerciseRunnerLifecycle(directory) {
  const { usingOwnedProcess } = await testingApi();
  const databasePath = join(directory, "runner-self-test.sqlite");
  const internalPort = await reservePort();
  const proxyPort = await reservePort();
  const internalOrigin = `http://127.0.0.1:${internalPort}`;
  const publicOrigin = `http://127.0.0.1:${proxyPort}`;
  const credentialProtectionKey = randomBytes(32);
  const credentials = await seedDatabase(
    databasePath,
    credentialProtectionKey,
    publicOrigin,
  );
  const authorization = `Basic ${Buffer.from(
    `${credentials.organizationId}/${credentials.principalId}`
      + `:${credentials.applicationPassword}`,
  ).toString("base64")}`;
  const principalPath = `/reserbase/dav/principals/${credentials.principalId}/`;
  const homePath = `/reserbase/dav/calendars/${credentials.principalId}/`;
  const collectionPath = `${homePath}bookings/`;
  const objectPath = `${collectionPath}runner-self-test.ics`;
  const start = new Date(Date.now() + 7 * 24 * 60 * 60 * 1_000);
  start.setUTCMinutes(0, 0, 0);
  const end = new Date(start.getTime() + 60 * 60 * 1_000);
  const calendar = (sequence, summary) => [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Reserbase Stage 4.1 Self Test//EN",
    "BEGIN:VEVENT",
    "UID:runner-self-test@example.test",
    `DTSTAMP:${calendarInstant(new Date())}`,
    `SEQUENCE:${sequence}`,
    `DTSTART:${calendarInstant(start)}`,
    `DTEND:${calendarInstant(end)}`,
    `SUMMARY:${summary}`,
    "X-RESERBASE-SERVICE-OFFERING-ID:stage-4-1-client-offering",
    "X-RESERBASE-PARTY-SIZE:1",
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");
  const propfind = '<D:propfind xmlns:D="DAV:" '
    + 'xmlns:C="urn:ietf:params:xml:ns:caldav"><D:prop>'
    + "<D:resourcetype/><D:current-user-principal/><D:principal-URL/>"
    + "<C:calendar-home-set/><D:displayname/><D:sync-token/>"
    + "</D:prop></D:propfind>";
  const query = '<C:calendar-query xmlns:C="urn:ietf:params:xml:ns:caldav" '
    + 'xmlns:D="DAV:"><D:prop><D:getetag/><C:calendar-data/></D:prop>'
    + "</C:calendar-query>";
  const multiget = '<C:calendar-multiget xmlns:C="urn:ietf:params:xml:ns:caldav" '
    + `xmlns:D="DAV:"><D:prop><D:getetag/></D:prop><D:href>${objectPath}`
    + "</D:href></C:calendar-multiget>";
  const sync = '<D:sync-collection xmlns:D="DAV:"><D:sync-token/>'
    + "<D:sync-level>1</D:sync-level><D:prop><D:getetag/></D:prop>"
    + "</D:sync-collection>";
  const trace = [];
  let proxy;
  let host;
  let etag;
  try {
    proxy = await startProxy(proxyPort, internalOrigin, trace);
    host = await startHost(internalPort, {
      RESERBASE_CREDENTIAL_PROTECTION_KEY: credentialProtectionKey.toString("base64url"),
      RESERBASE_DATABASE_PATH: databasePath,
      RESERBASE_PUBLIC_ORIGIN: publicOrigin,
    });
    const activeHost = host;
    const lifecycle = usingOwnedProcess(activeHost.owned, async () => {
      await waitForHealth(internalOrigin, activeHost);
      for (const operation of operationIds) {
        const request = (() => {
          if (operation === "discovery") {
            return { body: propfind, headers: { depth: "0" }, method: "PROPFIND", path: "/reserbase/dav" };
          }
          if (operation === "principal") {
            return { body: propfind, headers: { depth: "0" }, method: "PROPFIND", path: principalPath };
          }
          if (operation === "home-set") {
            return { body: propfind, headers: { depth: "1" }, method: "PROPFIND", path: homePath };
          }
          if (operation === "collection-list") {
            return { body: propfind, headers: { depth: "1" }, method: "PROPFIND", path: collectionPath };
          }
          if (operation === "create") {
            return {
              body: calendar(0, "Runner self-test booking"),
              headers: { "if-none-match": "*" },
              method: "PUT",
              path: objectPath,
            };
          }
          if (operation === "calendar-query") {
            return { body: query, headers: { depth: "1" }, method: "REPORT", path: collectionPath };
          }
          if (operation === "calendar-multiget") {
            return { body: multiget, headers: { depth: "1" }, method: "REPORT", path: collectionPath };
          }
          if (operation === "sync") {
            return { body: sync, headers: { depth: "1" }, method: "REPORT", path: collectionPath };
          }
          if (operation === "update") {
            return {
              body: calendar(1, "Runner self-test booking updated"),
              headers: { "if-match": etag },
              method: "PUT",
              path: objectPath,
            };
          }
          return {
            body: undefined,
            headers: { "if-match": etag },
            method: "DELETE",
            path: objectPath,
          };
        })();
        const response = await fetch(`${publicOrigin}${request.path}`, {
          body: request.body,
          headers: {
            authorization,
            ...(request.body === undefined
              ? {}
              : { "content-type": request.method === "PUT"
                ? "text/calendar; charset=utf-8"
                : "application/xml; charset=utf-8" }),
            ...request.headers,
          },
          method: request.method,
        });
        await response.body?.cancel();
        if (response.status !== expectedStatuses[operation]) {
          throw new Error(
            `CalDAV runner self-test ${operation} returned ${String(response.status)}.`,
          );
        }
        if (operation === "create" || operation === "update") {
          etag = response.headers.get("etag") ?? undefined;
          if (etag === undefined) throw new Error("CalDAV runner self-test ETag is missing.");
        }
      }
    });
    host = undefined;
    await lifecycle;
  } finally {
    if (proxy?.listening === true) {
      await new Promise((resolveClose) => proxy.close(resolveClose));
    }
    if (host !== undefined) await host.owned.close();
  }
  const expectedTrace = traceForSelfTest();
  if (JSON.stringify(trace) !== JSON.stringify(expectedTrace)) {
    throw new Error(
      "CalDAV runner self-test trace is not sanitized or complete: "
        + trace.map(({ operation, status }) => `${operation}:${String(status)}`).join(","),
    );
  }
  const finalBookingState = await inspectDatabase(databasePath);
  if (finalBookingState.matches !== true) {
    throw new Error("CalDAV runner self-test booking state does not match.");
  }
  return Object.freeze({
    finalBookingState,
    trace: Object.freeze(trace),
  });
}

function requireExternalDirectory(value) {
  if (typeof value !== "string" || !isAbsolute(value)) {
    throw new TypeError("--output-dir must be an absolute path outside the repository.");
  }
  const resolved = resolve(value);
  const relation = relative(repositoryRoot, resolved);
  if (relation === "" || (!relation.startsWith("..") && !isAbsolute(relation))) {
    throw new TypeError("--output-dir must be outside the repository.");
  }
  return resolved;
}

async function configureDavx5PortReverse(arguments_, profileId, port) {
  const serial = arguments_.get("adb-serial");
  if (profileId !== "davx5") {
    if (serial !== undefined) {
      throw new TypeError("--adb-serial is only valid for the davx5 profile.");
    }
    return undefined;
  }
  if (
    serial !== undefined
    && !/^[A-Za-z0-9._:-]{1,128}$/u.test(serial)
  ) throw new TypeError("--adb-serial is invalid.");
  const device = serial === undefined ? [] : ["-s", serial];
  const state = (await run("adb", [...device, "get-state"], { capture: true })).trim();
  if (state !== "device") throw new Error("The selected DAVx5 emulator is not ready.");
  const socket = `tcp:${String(port)}`;
  try {
    await run("adb", [...device, "reverse", socket, socket], { capture: true });
    const reversals = await run("adb", [...device, "reverse", "--list"], { capture: true });
    if (!reversals.split("\n").some((line) => (
      line.includes(socket) && line.trim().endsWith(`${socket} ${socket}`)
    ))) {
      throw new Error("DAVx5 emulator port reversal could not be verified.");
    }
  } catch (error) {
    await run(
      "adb",
      [...device, "reverse", "--remove", socket],
      { capture: true },
    ).catch(() => undefined);
    throw error;
  }
  return async () => {
    await run("adb", [...device, "reverse", "--remove", socket], { capture: true });
  };
}

async function waitForTester(durationValue) {
  if (durationValue !== undefined) {
    const duration = Number(durationValue);
    if (!Number.isInteger(duration) || duration < 1_000 || duration > 3_600_000) {
      throw new TypeError("--duration-ms must be between 1000 and 3600000.");
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, duration));
    return;
  }
  console.log("Complete the reviewed client sequence, then press Enter or send SIGINT.");
  await Promise.race([
    new Promise((resolveInput) => process.stdin.once("data", resolveInput)),
    new Promise((resolveSignal) => process.once("SIGINT", resolveSignal)),
  ]);
}

export async function runActualClientHostOwnership(options) {
  return options.usingOwnedProcess(
    options.host.owned,
    () => options.usingCleanup(options.run, [options.closeProxy]),
  );
}

export async function runActualClientCleanupScope(options) {
  return options.usingCleanup(options.run, [
    options.closeProxy,
    options.removeAndroidReverse,
    options.removeTemporaryDirectory,
  ]);
}

export async function runActualClientSignalOwnershipSelfTest(statePath) {
  if (!isAbsolute(statePath)) {
    throw new TypeError("Signal ownership self-test state path must be absolute.");
  }
  const { startOwnedProcess, usingOwnedProcess } = await testingApi();
  const temporaryDirectory = await mkdtemp(
    join(tmpdir(), "reserbase-actual-client-signal-"),
  );
  let owned;
  try {
    owned = await startOwnedProcess({
      args: [
        "--eval",
        "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)",
      ],
      command: process.execPath,
      cwd: repositoryRoot,
      processSignalHandling: "caller-sigint",
      shutdownTimeoutMs: 50,
      temporaryPaths: [temporaryDirectory],
    });
    const state = {
      ownedPid: owned.pid,
      ownedProcessGroupId: owned.processGroupId,
      phase: "ready",
      temporaryDirectory,
    };
    const pendingStatePath = `${statePath}.${process.pid}.tmp`;
    await writeFile(pendingStatePath, JSON.stringify(state));
    await rename(pendingStatePath, statePath);
    await usingOwnedProcess(owned, async () => waitForTester(undefined));
    await new Promise((resolveWait) => setTimeout(resolveWait, 75));
    await writeFile(pendingStatePath, JSON.stringify({
      ...state,
      phase: "complete",
      wroteEvidenceAfterSignal: true,
    }));
    await rename(pendingStatePath, statePath);
  } finally {
    if (owned !== undefined) await owned.close().catch(() => undefined);
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
}

async function actualRun(arguments_) {
  const profileId = arguments_.get("profile");
  if (!profileIds.includes(profileId)) {
    throw new TypeError("--profile must select apple-calendar, thunderbird, or davx5.");
  }
  const outputDirectory = requireExternalDirectory(arguments_.get("output-dir"));
  await mkdir(outputDirectory, { recursive: true });
  for (const artifact of [
    `${profileId}.result.json`,
    `${profileId}.trace.json`,
    "manifest.json",
  ]) {
    await access(join(outputDirectory, artifact)).then(
      () => { throw new Error(`Evidence artifact already exists: ${artifact}`); },
      () => undefined,
    );
  }
  await run("pnpm", ["--filter", "@reserbase/reference-next", "build"]);
  const [{
    usingCleanup,
    usingOwnedProcess,
    validateStage41CalDavClientEvidence,
  }, targets] = await Promise.all([
    import("../packages/testing/dist/index.js"),
    reviewedTargets(),
  ]);
  const profile = targets.find((candidate) => candidate.profileId === profileId);
  if (profile === undefined) throw new Error("Reviewed client profile was not found.");
  const commit = (await run("git", ["rev-parse", "HEAD"], { capture: true })).trim();
  if (!/^[a-f0-9]{40}$/u.test(commit)) throw new Error("Stage 4.1 commit is invalid.");
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "reserbase-stage-4-1-client-run-"));
  let proxy;
  let removeAndroidReverse;
  const closeProxy = async () => {
    if (proxy?.listening === true) {
      await new Promise((resolveClose) => proxy.close(resolveClose));
    }
  };
  return runActualClientCleanupScope({
    closeProxy,
    removeAndroidReverse: async () => {
      if (removeAndroidReverse !== undefined) await removeAndroidReverse();
    },
    removeTemporaryDirectory: () => rm(
      temporaryDirectory,
      { force: true, recursive: true },
    ),
    run: async () => {
      const databasePath = join(temporaryDirectory, "client.sqlite");
      const internalPort = await reservePort();
      const proxyPort = await reservePort();
      const internalOrigin = `http://127.0.0.1:${internalPort}`;
      const publicOrigin = `http://127.0.0.1:${proxyPort}`;
      removeAndroidReverse = await configureDavx5PortReverse(
        arguments_,
        profileId,
        proxyPort,
      );
      const credentialProtectionKey = randomBytes(32);
      const credentials = await seedDatabase(
        databasePath,
        credentialProtectionKey,
        publicOrigin,
      );
      const trace = [];
      proxy = await startProxy(proxyPort, internalOrigin, trace);
      const startedAt = new Date().toISOString();
      const importFile = `${profileId}.import.ics`;
      const host = await startHost(internalPort, {
        RESERBASE_CREDENTIAL_PROTECTION_KEY: credentialProtectionKey.toString("base64url"),
        RESERBASE_DATABASE_PATH: databasePath,
        RESERBASE_PUBLIC_ORIGIN: publicOrigin,
      }, "caller-sigint");
      await runActualClientHostOwnership({
        closeProxy,
        host,
        run: async () => {
          await writeFile(join(outputDirectory, importFile), [
            "BEGIN:VCALENDAR",
            "VERSION:2.0",
            "PRODID:-//Reserbase Stage 4.1 Acceptance//EN",
            "BEGIN:VEVENT",
            `UID:${profileId}-stage-4-1@example.test`,
            "DTSTAMP:20260726T000000Z",
            "SEQUENCE:0",
            "DTSTART:20260801T090000Z",
            "DTEND:20260801T100000Z",
            "SUMMARY:Stage 4.1 acceptance booking",
            "X-RESERBASE-SERVICE-OFFERING-ID:stage-4-1-client-offering",
            "X-RESERBASE-PARTY-SIZE:1",
            "END:VEVENT",
            "END:VCALENDAR",
            "",
          ].join("\r\n"), { flag: "wx" });
          await waitForHealth(internalOrigin, host);
          console.log(JSON.stringify({
            caldavUrl: `${publicOrigin}/reserbase/dav`,
            clientVersion: profile.clientVersion,
            importFile: join(outputDirectory, importFile),
            password: credentials.applicationPassword,
            platform: profile.platform,
            profileId,
            username: `${credentials.organizationId}/${credentials.principalId}`,
          }));
          await waitForTester(arguments_.get("duration-ms"));
        },
        usingCleanup,
        usingOwnedProcess,
      });
      const finalBookingState = await inspectDatabase(databasePath);
      const result = await writeResultBundle({
        commit,
        directory: outputDirectory,
        finalBookingState,
        finishedAt: new Date().toISOString(),
        profile,
        startedAt,
        trace,
      });
      const aggregate = result.overall === "pass"
        ? await aggregateIfComplete(
            outputDirectory,
            commit,
            targets,
            validateStage41CalDavClientEvidence,
          )
        : undefined;
      console.log(JSON.stringify({
        aggregateComplete: aggregate !== undefined,
        overall: result.overall,
        profileId,
        resultFile: join(outputDirectory, `${profileId}.result.json`),
        traceFile: join(outputDirectory, `${profileId}.trace.json`),
      }));
      if (result.overall !== "pass") process.exitCode = 1;
    },
    usingCleanup,
  });
}

if (
  process.argv[1] !== undefined
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const arguments_ = parseCalDavAcceptanceArguments(process.argv.slice(2));
  if (arguments_.has("signal-ownership-self-test")) {
    await runActualClientSignalOwnershipSelfTest(
      arguments_.get("signal-ownership-self-test"),
    );
  } else if (arguments_.has("self-test")) await selfTest();
  else await actualRun(arguments_);
}
