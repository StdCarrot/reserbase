import { Buffer } from "node:buffer";
import { createCipheriv, randomBytes } from "node:crypto";
import { createServer } from "node:http";

import {
  createAuthAdapter,
  createExternalIdentityService,
  createOAuthManagementStore,
} from "../../dist/index.js";
import { createSystemOperationScope } from "../../../core/dist/index.js";
import {
  createIdempotencyService,
  createOAuthManagementOperationServices,
  createPublicMutationExecutor,
  createSystemAuditService,
} from "../../../server/dist/index.js";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmSystemAuditRepository,
  createTypeOrmSystemIdempotencyRepository,
} from "../../../typeorm/dist/index.js";
import { DataSource } from "typeorm";

const maximumMessageBytes = 16 * 1024;
const identifierPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const supportedCommands = new Set([
  "initialize",
  "oauth-client-create",
  "oauth-client-revoke",
  "origin",
  "shutdown",
  "signing-key-revoke",
  "signing-key-rotate",
]);

let dataSource;
let management;
let server;
let serverOrigin;
let systemScope;
let shuttingDown = false;

function environmentKey(name, label) {
  const value = process.env[name];
  delete process.env[name];
  const decoded = value === undefined ? Buffer.alloc(0) : Buffer.from(
    value,
    "base64url",
  );
  if (
    value === undefined
    || decoded.byteLength !== 32
    || decoded.toString("base64url") !== value
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return decoded;
}

const credentialProtectionKey = environmentKey(
  "RESERBASE_OAUTH_LIVE_CREDENTIAL_KEY",
  "Credential protection key",
);
const resultProtectionKey = environmentKey(
  "RESERBASE_OAUTH_LIVE_RESULT_KEY",
  "Worker result protection key",
);

function exactObject(value, keys) {
  return typeof value === "object"
    && value !== null
    && !Array.isArray(value)
    && Object.keys(value).length === keys.length
    && Object.keys(value).every((key) => keys.includes(key));
}

function requiredString(value, label, maximumLength = 4_096) {
  if (
    typeof value !== "string"
    || value.length === 0
    || Array.from(value).length > maximumLength
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

function requiredIdentifier(value, label) {
  const identifier = requiredString(value, label, 128);
  if (!identifierPattern.test(identifier)) {
    throw new TypeError(`${label} is invalid.`);
  }
  return identifier;
}

function requiredPort(value) {
  if (!Number.isInteger(value) || value < 1 || value > 65_535) {
    throw new TypeError("PostgreSQL port is invalid.");
  }
  return value;
}

function nullablePassword(value) {
  if (value === null) return undefined;
  return requiredString(value, "PostgreSQL password", 1_024);
}

function canonicalUrl(value, label) {
  const supplied = requiredString(value, label);
  const parsed = new URL(supplied);
  if (
    (
      parsed.href !== supplied
      && !(parsed.pathname === "/" && parsed.href === `${supplied}/`)
    )
    || parsed.hash !== ""
    || parsed.search !== ""
    || parsed.username !== ""
    || parsed.password !== ""
    || (
      parsed.protocol !== "https:"
      && !(
        parsed.protocol === "http:"
        && parsed.hostname === "127.0.0.1"
      )
    )
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return supplied;
}

function publicOrigin(value) {
  const supplied = canonicalUrl(value, "OAuth public origin");
  if (new URL(supplied).origin !== supplied) {
    throw new TypeError("OAuth public origin is invalid.");
  }
  return supplied;
}

function initializeInput(value) {
  const keys = [
    "audience",
    "database",
    "host",
    "issuer",
    "password",
    "port",
    "publicOrigin",
    "schema",
    "username",
  ];
  if (!exactObject(value, keys)) {
    throw new TypeError("OAuth live-provider initialization is invalid.");
  }
  const origin = publicOrigin(value.publicOrigin);
  const issuer = canonicalUrl(value.issuer, "OAuth issuer");
  const audience = canonicalUrl(value.audience, "OAuth audience");
  if (
    new URL(issuer).origin !== origin
    || new URL(audience).origin !== origin
  ) {
    throw new TypeError("OAuth live-provider origins do not match.");
  }
  return Object.freeze({
    audience,
    database: requiredIdentifier(value.database, "PostgreSQL database"),
    host: requiredString(value.host, "PostgreSQL host", 255),
    issuer,
    password: nullablePassword(value.password),
    port: requiredPort(value.port),
    protectionKey: Uint8Array.from(credentialProtectionKey),
    publicOrigin: origin,
    schema: requiredIdentifier(value.schema, "PostgreSQL schema"),
    username: requiredString(value.username, "PostgreSQL username", 255),
  });
}

function protectResultSecret(secret, clientId) {
  const plaintext = Buffer.from(
    requiredString(secret, "OAuth client secret", 128),
    "utf8",
  );
  const initializationVector = randomBytes(12);
  const cipher = createCipheriv(
    "aes-256-gcm",
    resultProtectionKey,
    initializationVector,
  );
  cipher.setAAD(Buffer.from(clientId, "utf8"));
  try {
    const ciphertext = Buffer.concat([
      cipher.update(plaintext),
      cipher.final(),
    ]);
    return Object.freeze({
      algorithm: "A256GCM",
      ciphertext: ciphertext.toString("base64url"),
      initializationVector: initializationVector.toString("base64url"),
      tag: cipher.getAuthTag().toString("base64url"),
    });
  } finally {
    plaintext.fill(0);
  }
}

function managementInput(value, keys, label) {
  if (!exactObject(value, keys)) {
    throw new TypeError(`${label} command is invalid.`);
  }
  return value;
}

function stringArray(value, label, maximumEntries = 16) {
  if (
    !Array.isArray(value)
    || value.length > maximumEntries
    || value.some((entry) => (
      typeof entry !== "string"
      || entry.length === 0
      || Array.from(entry).length > 2_048
    ))
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return Object.freeze([...value]);
}

function activeManagement() {
  if (management === undefined || systemScope === undefined) {
    throw new TypeError("OAuth live-provider worker is not initialized.");
  }
  return Object.freeze({ management, systemScope });
}

async function requestBody(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += bytes.byteLength;
    if (length > 1024 * 1024) {
      throw new RangeError("OAuth protocol request body is too large.");
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

function startProtocolServer(protocol, issuer) {
  const publicIssuer = new URL(issuer);
  const activeServer = createServer(async (incoming, outgoing) => {
    try {
      const local = new URL(incoming.url ?? "/", "http://127.0.0.1");
      const target = new URL(`${local.pathname}${local.search}`, publicIssuer.origin);
      const method = incoming.method ?? "GET";
      const body = method === "GET" || method === "HEAD"
        ? undefined
        : await requestBody(incoming);
      const headers = new Headers();
      for (const name of [
        "accept",
        "authorization",
        "content-type",
        "cookie",
        "origin",
      ]) {
        const value = incoming.headers[name];
        if (value !== undefined) headers.set(
          name,
          Array.isArray(value) ? value.join(", ") : value,
        );
      }
      const response = await protocol.handle(new Request(target, {
        method,
        headers,
        ...(body === undefined ? {} : { body }),
      }));
      const responseBody = Buffer.from(await response.arrayBuffer());
      outgoing.statusCode = response.status;
      for (const [name, value] of response.headers) {
        outgoing.setHeader(name, value);
      }
      outgoing.setHeader("x-reserbase-worker-route", target.pathname);
      outgoing.setHeader("x-reserbase-worker-method", method);
      outgoing.setHeader(
        "x-reserbase-worker-body-bytes",
        String(responseBody.byteLength),
      );
      outgoing.end(responseBody);
    } catch {
      if (!outgoing.headersSent) outgoing.statusCode = 500;
      outgoing.end();
    }
  });
  return new Promise((resolve, reject) => {
    activeServer.once("error", reject);
    activeServer.listen(0, "127.0.0.1", () => {
      const address = activeServer.address();
      if (address === null || typeof address === "string") {
        reject(new TypeError("OAuth worker HTTP server address is invalid."));
        return;
      }
      resolve(Object.freeze({
        origin: `http://127.0.0.1:${address.port}`,
        server: activeServer,
      }));
    });
  });
}

async function initialize(payload) {
  if (dataSource !== undefined) {
    throw new TypeError("OAuth live-provider worker is already initialized.");
  }
  const input = initializeInput(payload);
  const namespace = createDatabaseNamespace({
    dialect: "postgres",
    schema: input.schema,
  });
  const configuration = createReserbaseDataSourceConfiguration(namespace);
  const candidate = new DataSource({
    type: "postgres",
    host: input.host,
    port: input.port,
    username: input.username,
    password: input.password,
    database: input.database,
    ...configuration,
  });
  try {
    await candidate.initialize();
    const authAdapter = createAuthAdapter({
      credentialProtectionKey: input.protectionKey,
      dataSource: candidate,
      issuer: input.issuer,
      publicClients: [{
        clientId: "oauth-live-public-client",
        redirectUris: [`${input.publicOrigin}/oauth-live/callback`],
      }],
      publicOrigin: input.publicOrigin,
      resourceAudience: input.audience,
      resourceScopes: ["api:read"],
    });
    const oauthManagement = createOAuthManagementStore({
      credentialProtectionKey: input.protectionKey,
      dataSource: candidate,
    });
    const createdManagement = createOAuthManagementOperationServices({
      audit: createSystemAuditService({
        store: createTypeOrmSystemAuditRepository(candidate),
      }),
      externalIdentities: createExternalIdentityService({
        credentialProtectionKey: input.protectionKey,
        dataSource: candidate,
      }),
      mutationExecutor: createPublicMutationExecutor({
        idempotency: createIdempotencyService({
          store: createTypeOrmSystemIdempotencyRepository(candidate),
        }),
      }),
      oauthClients: oauthManagement.oauthClients,
      signingKeys: oauthManagement.signingKeys,
    });
    const listening = await startProtocolServer(
      { handle: authAdapter.oauth.handle },
      input.issuer,
    );
    dataSource = candidate;
    management = createdManagement;
    server = listening.server;
    serverOrigin = listening.origin;
    systemScope = createSystemOperationScope({
      principal: {
        kind: "principal",
        principalId: "oauth-live-system-admin",
      },
      requestId: "oauth-live-provider-worker",
    });
    return Object.freeze({ origin: serverOrigin });
  } catch (error) {
    if (candidate.isInitialized) await candidate.destroy();
    throw error;
  }
}

async function execute(type, payload) {
  if (type === "initialize") return initialize(payload);
  if (type === "origin") {
    managementInput(payload, [], "Origin");
    return requiredString(serverOrigin, "OAuth worker origin");
  }
  if (type === "shutdown") {
    managementInput(payload, [], "Shutdown");
    return null;
  }
  const active = activeManagement();
  if (type === "oauth-client-create") {
    const input = managementInput(payload, [
      "clientId",
      "clientType",
      "grantTypes",
      "redirectUris",
      "scopes",
    ], "OAuth client creation");
    const clientId = requiredIdentifier(
      input.clientId,
      "OAuth client identifier",
    );
    const result = await active.management.oauthClient.create(active.systemScope, {
      clientId,
      clientType: input.clientType,
      grantTypes: stringArray(input.grantTypes, "OAuth client grants"),
      redirectUris: stringArray(input.redirectUris, "OAuth redirect URIs"),
      scopes: stringArray(input.scopes, "OAuth client scopes"),
    });
    if (
      typeof result !== "object"
      || result === null
      || !("secret" in result)
    ) {
      throw new TypeError("OAuth client creation result is invalid.");
    }
    return Object.freeze({
      clientId,
      secretEnvelope: protectResultSecret(result.secret, clientId),
    });
  }
  if (type === "oauth-client-revoke") {
    const input = managementInput(
      payload,
      ["clientId", "idempotencyKey"],
      "OAuth client revocation",
    );
    return active.management.oauthClient.revoke(active.systemScope, {
      clientId: requiredIdentifier(input.clientId, "OAuth client identifier"),
      idempotencyKey: requiredIdentifier(
        input.idempotencyKey,
        "OAuth client idempotency key",
      ),
    });
  }
  if (type === "signing-key-rotate") {
    const input = managementInput(
      payload,
      ["idempotencyKey", "overlapSeconds"],
      "Signing-key rotation",
    );
    return active.management.signingKey.rotate(active.systemScope, {
      idempotencyKey: requiredIdentifier(
        input.idempotencyKey,
        "Signing-key idempotency key",
      ),
      overlapSeconds: input.overlapSeconds,
    });
  }
  if (type === "signing-key-revoke") {
    const input = managementInput(
      payload,
      ["idempotencyKey", "keyId"],
      "Signing-key revocation",
    );
    return active.management.signingKey.revoke(active.systemScope, {
      idempotencyKey: requiredIdentifier(
        input.idempotencyKey,
        "Signing-key idempotency key",
      ),
      keyId: requiredIdentifier(input.keyId, "Signing-key identifier"),
    });
  }
  throw new TypeError("OAuth live-provider command is unsupported.");
}

function safeFailure(error) {
  const code = typeof error?.code === "string"
    && /^[A-Z][A-Z0-9_]{0,63}$/u.test(error.code)
    ? error.code
    : error instanceof TypeError
      ? "INVALID_COMMAND"
      : "WORKER_COMMAND_FAILED";
  return Object.freeze({
    code,
    message: code === "INVALID_COMMAND"
      ? "OAuth live-provider command is invalid."
      : "OAuth live-provider command failed.",
  });
}

async function cleanup() {
  if (shuttingDown) return;
  shuttingDown = true;
  if (server !== undefined) {
    await new Promise((resolve) => server.close(() => resolve()));
  }
  if (dataSource?.isInitialized) await dataSource.destroy();
  credentialProtectionKey.fill(0);
  resultProtectionKey.fill(0);
}

function sendResult(result, afterSend) {
  const serialized = JSON.stringify(result);
  if (Buffer.byteLength(serialized) > maximumMessageBytes) {
    process.send?.({
      kind: "result",
      id: result.id,
      ok: false,
      error: {
        code: "WORKER_RESULT_TOO_LARGE",
        message: "OAuth live-provider result exceeded its limit.",
      },
    }, afterSend);
    return;
  }
  process.send?.(result, afterSend);
}

process.on("message", async (message) => {
  if (
    !exactObject(message, ["kind", "id", "type", "payload"])
    || message.kind !== "command"
    || !identifierPattern.test(message.id)
    || typeof message.type !== "string"
    || !supportedCommands.has(message.type)
    || Buffer.byteLength(JSON.stringify(message)) > maximumMessageBytes
  ) {
    return;
  }
  try {
    const value = await execute(message.type, message.payload);
    sendResult({
      kind: "result",
      id: message.id,
      ok: true,
      value,
    }, message.type === "shutdown"
      ? () => void cleanup().finally(() => process.exit(0))
      : undefined);
  } catch (error) {
    sendResult({
      kind: "result",
      id: message.id,
      ok: false,
      error: safeFailure(error),
    });
  }
});

process.once("disconnect", () => void cleanup().finally(() => process.exit(0)));
process.once("SIGTERM", () => void cleanup().finally(() => process.exit(0)));
