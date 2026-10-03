import { fork, type ChildProcess } from "node:child_process";
import {
  createDecipheriv,
  createPublicKey,
  randomBytes,
  verify as verifySignature,
} from "node:crypto";
import { stat } from "node:fs/promises";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";

import { createDatabaseFixture } from "@reserbase/testing";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
} from "@reserbase/typeorm";
import { afterEach, describe, expect, test } from "vitest";

const commandTimeoutMilliseconds = 20_000;
const workerPath = fileURLToPath(new URL(
  "./fixtures/oauth-live-provider-worker.mjs",
  import.meta.url,
));
const requiredBuildArtifacts = Object.freeze([
  [
    new URL("../src/index.ts", import.meta.url),
    new URL("../dist/index.js", import.meta.url),
  ],
  [
    new URL("../src/oauth/client-registry.ts", import.meta.url),
    new URL("../dist/oauth/client-registry.js", import.meta.url),
  ],
  [
    new URL("../src/oauth/fetch-handler.ts", import.meta.url),
    new URL("../dist/oauth/fetch-handler.js", import.meta.url),
  ],
  [
    new URL("../src/oauth/protocol-handler.ts", import.meta.url),
    new URL("../dist/oauth/protocol-handler.js", import.meta.url),
  ],
  [
    new URL("../src/oauth/provider-config.ts", import.meta.url),
    new URL("../dist/oauth/provider-config.js", import.meta.url),
  ],
  [
    new URL("../src/oauth/signing-keys.ts", import.meta.url),
    new URL("../dist/oauth/signing-keys.js", import.meta.url),
  ],
  [
    new URL("../../core/src/index.ts", import.meta.url),
    new URL("../../core/dist/index.js", import.meta.url),
  ],
  [
    new URL("../../server/src/index.ts", import.meta.url),
    new URL("../../server/dist/index.js", import.meta.url),
  ],
  [
    new URL("../../typeorm/src/index.ts", import.meta.url),
    new URL("../../typeorm/dist/index.js", import.meta.url),
  ],
] as const);

type WorkerResult = Readonly<{
  id: string;
  kind: "result";
  ok: boolean;
  value?: unknown;
  error?: Readonly<{ code: string; message: string }>;
}>;

type SecretEnvelope = Readonly<{
  algorithm: "A256GCM";
  ciphertext: string;
  initializationVector: string;
  tag: string;
}>;

const activeWorkers = new Set<LiveProviderWorker>();

function environmentPort(name: string, fallback: number) {
  const value = process.env[name];
  if (value === undefined) return fallback;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new TypeError(`${name} must be a valid TCP port.`);
  }
  return port;
}

async function requireFreshWorkerBuild() {
  try {
    for (const [source, artifact] of requiredBuildArtifacts) {
      const [sourceStatus, artifactStatus] = await Promise.all([
        stat(source),
        stat(artifact),
      ]);
      if (artifactStatus.mtimeMs < sourceStatus.mtimeMs) throw new Error();
    }
  } catch {
    throw new Error(
      "OAuth live-provider worker build is missing or stale. Run `pnpm --filter @reserbase/reference-next^... build` before this integration test.",
    );
  }
}

function exactObject(value: unknown, keys: readonly string[]) {
  return typeof value === "object"
    && value !== null
    && !Array.isArray(value)
    && Object.keys(value).length === keys.length
    && Object.keys(value).every((key) => keys.includes(key));
}

class LiveProviderWorker {
  readonly #child: ChildProcess;
  readonly #exited: Promise<void>;
  readonly #pending = new Map<string, Readonly<{
    reject(error: Error): void;
    resolve(value: unknown): void;
    timeout: NodeJS.Timeout;
  }>>();
  readonly #sensitiveValues = new Set<string>();
  readonly #ipcTranscript: string[] = [];
  #output = "";
  #sequence = 0;

  constructor(
    credentialProtectionKey: string,
    resultProtectionKey: Uint8Array,
  ) {
    this.#child = fork(workerPath, [], {
      env: {
        ...process.env,
        NODE_ENV: "test",
        RESERBASE_OAUTH_LIVE_CREDENTIAL_KEY: credentialProtectionKey,
        RESERBASE_OAUTH_LIVE_RESULT_KEY: Buffer.from(resultProtectionKey)
          .toString("base64url"),
      },
      serialization: "json",
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    this.#exited = new Promise((resolve) => {
      this.#child.once("exit", () => resolve());
    });
    const capture = (chunk: Buffer) => {
      this.#output = `${this.#output}${chunk.toString()}`.slice(-65_536);
    };
    this.#child.stdout?.on("data", capture);
    this.#child.stderr?.on("data", capture);
    this.#child.on("message", (message) => this.#receive(message));
    this.#child.once("exit", (code, signal) => {
      const error = new Error(
        `OAuth live-provider worker exited unexpectedly (code ${String(code)}, signal ${String(signal)}). ${this.safeOutput()}`,
      );
      for (const pending of this.#pending.values()) {
        clearTimeout(pending.timeout);
        pending.reject(error);
      }
      this.#pending.clear();
    });
    activeWorkers.add(this);
  }

  rememberSensitive(value: string) {
    if (value.length > 0) this.#sensitiveValues.add(value);
  }

  safeOutput() {
    let output = this.#output;
    for (const value of this.#sensitiveValues) {
      output = output.replaceAll(value, "[REDACTED]");
    }
    return output;
  }

  #receive(message: unknown) {
    this.#ipcTranscript.push(JSON.stringify(message));
    if (
      !exactObject(message, ["kind", "id", "ok", "value"])
      && !exactObject(message, ["kind", "id", "ok", "error"])
    ) return;
    const result = message as WorkerResult;
    if (
      result.kind !== "result"
      || typeof result.id !== "string"
      || typeof result.ok !== "boolean"
    ) return;
    const pending = this.#pending.get(result.id);
    if (pending === undefined) return;
    this.#pending.delete(result.id);
    clearTimeout(pending.timeout);
    if (result.ok) {
      pending.resolve(result.value);
      return;
    }
    const code = result.error?.code ?? "WORKER_COMMAND_FAILED";
    const errorMessage = result.error?.message ?? "Worker command failed.";
    pending.reject(new Error(`${code}: ${errorMessage} ${this.safeOutput()}`));
  }

  command(type: string, payload: unknown): Promise<unknown> {
    const id = `command-${++this.#sequence}`;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(
          `OAuth live-provider worker command timed out. ${this.safeOutput()}`,
        ));
      }, commandTimeoutMilliseconds);
      this.#pending.set(id, { reject, resolve, timeout });
      const message = { kind: "command", id, type, payload };
      this.#ipcTranscript.push(JSON.stringify(message));
      this.#child.send(message, (error) => {
        if (error === null) return;
        const pending = this.#pending.get(id);
        if (pending === undefined) return;
        this.#pending.delete(id);
        clearTimeout(pending.timeout);
        reject(new Error(
          `OAuth live-provider worker command could not be sent. ${this.safeOutput()}`,
          { cause: error },
        ));
      });
    });
  }

  ipcContains(value: string) {
    return this.#ipcTranscript.some((message) => message.includes(value));
  }

  async close() {
    if (this.#child.exitCode !== null || this.#child.signalCode !== null) {
      activeWorkers.delete(this);
      await this.#exited;
      return;
    }
    let gracefulTimeout: NodeJS.Timeout | undefined;
    try {
      const shutdown = this.command("shutdown", {}).catch(() => undefined);
      void shutdown;
      await Promise.race([
        this.#exited,
        new Promise<void>((resolve) => {
          gracefulTimeout = setTimeout(resolve, 5_000);
          gracefulTimeout.unref();
        }),
      ]);
    } finally {
      clearTimeout(gracefulTimeout);
      if (this.#child.exitCode === null && this.#child.signalCode === null) {
        this.#child.kill("SIGKILL");
        let forcedTimeout: NodeJS.Timeout | undefined;
        await Promise.race([
          this.#exited,
          new Promise<void>((resolve) => {
            forcedTimeout = setTimeout(resolve, 5_000);
            forcedTimeout.unref();
          }),
        ]);
        clearTimeout(forcedTimeout);
      }
      if (this.#child.exitCode === null && this.#child.signalCode === null) {
        throw new Error("OAuth live-provider worker could not be stopped.");
      }
      activeWorkers.delete(this);
    }
  }
}

function decodeEnvelopePart(value: unknown, label: string) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/u.test(value)) {
    throw new TypeError(`${label} is invalid.`);
  }
  const decoded = Buffer.from(value, "base64url");
  if (decoded.toString("base64url") !== value) {
    throw new TypeError(`${label} is invalid.`);
  }
  return decoded;
}

function openWorkerSecret(
  value: unknown,
  resultProtectionKey: Uint8Array,
  clientId: string,
) {
  if (
    !exactObject(value, [
      "algorithm",
      "ciphertext",
      "initializationVector",
      "tag",
    ])
    || (value as SecretEnvelope).algorithm !== "A256GCM"
  ) {
    throw new TypeError("Worker secret envelope is invalid.");
  }
  const envelope = value as SecretEnvelope;
  const initializationVector = decodeEnvelopePart(
    envelope.initializationVector,
    "Worker secret initialization vector",
  );
  const tag = decodeEnvelopePart(envelope.tag, "Worker secret tag");
  if (initializationVector.byteLength !== 12 || tag.byteLength !== 16) {
    throw new TypeError("Worker secret envelope is invalid.");
  }
  const decipher = createDecipheriv(
    "aes-256-gcm",
    resultProtectionKey,
    initializationVector,
  );
  decipher.setAAD(Buffer.from(clientId, "utf8"));
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([
    decipher.update(decodeEnvelopePart(
      envelope.ciphertext,
      "Worker secret ciphertext",
    )),
    decipher.final(),
  ]);
  try {
    return plaintext.toString("utf8");
  } finally {
    plaintext.fill(0);
  }
}

function requiredString(
  value: unknown,
  label: string,
  pattern: RegExp = /^.{1,4096}$/u,
) {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

async function reserveLoopbackOrigin() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  await new Promise<void>((resolve, reject) => server.close((error) => (
    error === undefined ? resolve() : reject(error)
  )));
  if (address === null || typeof address === "string") {
    throw new TypeError("OAuth public origin port reservation failed.");
  }
  return `http://127.0.0.1:${address.port}`;
}

async function responseStatus(
  origin: string,
  path: string,
  init?: RequestInit,
) {
  const response = await fetch(`${origin}${path}`, {
    ...init,
    redirect: "manual",
    signal: AbortSignal.timeout(commandTimeoutMilliseconds),
  });
  return response;
}

function authorizationPath(
  issuer: string,
  clientId: string,
  redirectUri: string,
  audience: string,
) {
  const request = new URL(`${issuer}/auth`);
  request.searchParams.set("client_id", clientId);
  request.searchParams.set("code_challenge", "A".repeat(43));
  request.searchParams.set("code_challenge_method", "S256");
  request.searchParams.set("redirect_uri", redirectUri);
  request.searchParams.set("resource", audience);
  request.searchParams.set("response_type", "code");
  request.searchParams.set("scope", "openid api:read");
  return `${request.pathname}${request.search}`;
}

async function issueClientCredentialsToken(input: Readonly<{
  audience: string;
  clientId: string;
  clientSecret: string;
  issuer: string;
  workerOrigin: string;
}>) {
  const tokenPath = `${new URL(input.issuer).pathname.replace(/\/$/u, "")}/token`;
  const response = await responseStatus(input.workerOrigin, tokenPath, {
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from(
        `${input.clientId}:${input.clientSecret}`,
      ).toString("base64")}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      resource: input.audience,
      scope: "api:read",
    }),
  });
  if (response.status !== 200) {
    throw new Error(
      `OAuth token endpoint returned ${response.status} for ${
        response.headers.get("x-reserbase-worker-route") ?? "unknown route"
      } with ${response.headers.get("x-reserbase-worker-method") ?? "unknown method"}.`,
    );
  }
  const responseText = await response.text();
  let body: Readonly<Record<string, unknown>>;
  try {
    body = JSON.parse(responseText) as Readonly<Record<string, unknown>>;
  } catch {
    throw new TypeError(
      `OAuth token response is invalid (bytes ${Buffer.byteLength(responseText)}, worker bytes ${response.headers.get("x-reserbase-worker-body-bytes") ?? "unknown"}, content-length ${response.headers.get("content-length") ?? "none"}, content-type ${response.headers.get("content-type") ?? "none"}).`,
    );
  }
  return requiredString(
    body.access_token,
    "OAuth access token",
    /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u,
  );
}

async function jwks(workerOrigin: string, issuer: string) {
  const jwksPath = `${new URL(issuer).pathname.replace(/\/$/u, "")}/jwks`;
  const response = await responseStatus(workerOrigin, jwksPath);
  if (response.status !== 200) {
    throw new Error(`OAuth JWKS endpoint returned ${response.status}.`);
  }
  const body = await response.json() as Readonly<{ keys?: unknown }>;
  if (!Array.isArray(body.keys) || body.keys.length > 64) {
    throw new TypeError("OAuth JWKS response is invalid.");
  }
  return body.keys as readonly Readonly<Record<string, unknown>>[];
}

function tokenHeader(token: string) {
  const encoded = token.split(".")[0];
  if (encoded === undefined) throw new TypeError("OAuth token header is missing.");
  const value = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as unknown;
  if (!exactObject(value, ["alg", "kid", "typ"])) {
    throw new TypeError("OAuth token header is invalid.");
  }
  return value as Readonly<{ alg: string; kid: string; typ: string }>;
}

function verifiesWith(
  token: string,
  keys: readonly Readonly<Record<string, unknown>>[],
) {
  const [header, payload, signature] = token.split(".");
  if (header === undefined || payload === undefined || signature === undefined) {
    return false;
  }
  const keyId = tokenHeader(token).kid;
  const key = keys.find(({ kid }) => kid === keyId);
  if (key === undefined || "d" in key) return false;
  try {
    return verifySignature(
      "sha256",
      Buffer.from(`${header}.${payload}`, "ascii"),
      {
        dsaEncoding: "ieee-p1363",
        key: createPublicKey({
          format: "jwk",
          key: key as JsonWebKey,
        }),
      },
      Buffer.from(signature, "base64url"),
    );
  } catch {
    return false;
  }
}

afterEach(async () => {
  await Promise.all([...activeWorkers].map((worker) => worker.close()));
});

describe("OAuth live provider across independent processes", () => {
  test("reloads committed clients and signing keys from shared PostgreSQL state", async () => {
    await requireFreshWorkerBuild();
    const fixture = await createDatabaseFixture("postgres");
    const schema = "oauth_live_provider";
    const namespace = createDatabaseNamespace({ dialect: "postgres", schema });
    const configuration = createReserbaseDataSourceConfiguration(namespace);
    const setup = fixture.createDataSource(configuration);
    const protectionKey = randomBytes(32).toString("base64url");
    const resultProtectionKey = randomBytes(32);
    const resultProtectionKeyMarker = resultProtectionKey.toString("base64url");
    const issuer = `${await reserveLoopbackOrigin()}/oauth`;
    const publicOrigin = new URL(issuer).origin;
    const audience = `${publicOrigin}/api/reserbase/v1`;
    const redirectUri = `${publicOrigin}/oauth/callback`;
    const workers: LiveProviderWorker[] = [];
    const sensitiveValues: string[] = [
      protectionKey,
      resultProtectionKeyMarker,
    ];

    try {
      await setup.initialize();
      await setup.runMigrations();
      await setup.getRepository("ReserbasePrincipal").insert({
        kind: "principal",
        principalId: "oauth-live-system-admin",
      });
      await setup.destroy();

      const initializePayload = {
        audience,
        database: fixture.databaseName,
        host: process.env.RESERBASE_POSTGRES_HOST ?? "127.0.0.1",
        issuer,
        password: process.env.RESERBASE_POSTGRES_PASSWORD ?? null,
        port: environmentPort("RESERBASE_POSTGRES_PORT", 55_432),
        publicOrigin,
        schema,
        username: process.env.RESERBASE_POSTGRES_USER ?? "postgres",
      };
      const initializations: Promise<unknown>[] = [];
      for (let index = 0; index < 2; index += 1) {
        const worker = new LiveProviderWorker(
          protectionKey,
          resultProtectionKey,
        );
        workers.push(worker);
        for (const secret of sensitiveValues) worker.rememberSensitive(secret);
        initializations.push(worker.command("initialize", initializePayload));
      }
      for (const initialized of await Promise.all(initializations)) {
        if (!exactObject(initialized, ["origin"])) {
          throw new TypeError("OAuth live-provider worker readiness is invalid.");
        }
      }
      const [first, second] = workers;
      const firstOrigin = requiredString(
        (await first!.command("origin", {})) as string,
        "First worker origin",
        /^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/u,
      );
      const secondOrigin = requiredString(
        (await second!.command("origin", {})) as string,
        "Second worker origin",
        /^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/u,
      );
      expect(firstOrigin).not.toBe(secondOrigin);
      const [firstInitialKeys, secondInitialKeys] = await Promise.all([
        jwks(firstOrigin, issuer),
        jwks(secondOrigin, issuer),
      ]);
      expect(firstInitialKeys).toHaveLength(1);
      expect(secondInitialKeys).toHaveLength(1);
      expect(secondInitialKeys[0]?.kid).toBe(firstInitialKeys[0]?.kid);

      const created = await first!.command("oauth-client-create", {
        clientId: "oauth-live-client",
        clientType: "CONFIDENTIAL",
        grantTypes: ["authorization_code", "client_credentials"],
        redirectUris: [redirectUri],
        scopes: ["openid", "api:read"],
      }) as Readonly<Record<string, unknown>>;
      const clientSecret = requiredString(
        openWorkerSecret(
          created.secretEnvelope,
          resultProtectionKey,
          "oauth-live-client",
        ),
        "OAuth client secret",
        /^[A-Za-z0-9_-]{43}$/u,
      );
      sensitiveValues.push(clientSecret);
      for (const worker of workers) worker.rememberSensitive(clientSecret);
      expect(workers.some((worker) => worker.ipcContains(protectionKey)))
        .toBe(false);
      expect(workers.some((worker) => (
        worker.ipcContains(resultProtectionKeyMarker)
      ))).toBe(false);
      expect(workers.some((worker) => worker.ipcContains(clientSecret)))
        .toBe(false);
      const authorization = authorizationPath(
        issuer,
        "oauth-live-client",
        redirectUri,
        audience,
      );
      for (const origin of [firstOrigin, secondOrigin]) {
        const authorizationResponse = await responseStatus(origin, authorization);
        expect(authorizationResponse.status).toBe(303);
        const interactionLocation = authorizationResponse.headers.get("location");
        expect(interactionLocation === null
          ? null
          : new URL(interactionLocation, issuer).href)
          .toMatch(new RegExp(
            `^${issuer.replaceAll(".", "\\.")}\/interactions\/consent\\?interaction=`,
            "u",
          ));
        const token = await issueClientCredentialsToken({
          audience,
          clientId: "oauth-live-client",
          clientSecret,
          issuer,
          workerOrigin: origin,
        });
        sensitiveValues.push(token);
        for (const worker of workers) worker.rememberSensitive(token);
      }

      const oldToken = await issueClientCredentialsToken({
        audience,
        clientId: "oauth-live-client",
        clientSecret,
        issuer,
        workerOrigin: firstOrigin,
      });
      sensitiveValues.push(oldToken);
      for (const worker of workers) worker.rememberSensitive(oldToken);
      const oldKeyId = tokenHeader(oldToken).kid;
      const rotated = await first!.command("signing-key-rotate", {
        idempotencyKey: "oauth-live-rotation",
        overlapSeconds: 900,
      }) as Readonly<{ payload?: Readonly<{ keyId?: unknown }> }>;
      const newKeyId = requiredString(
        rotated.payload?.keyId,
        "Rotated OAuth signing-key identifier",
      );
      expect(newKeyId).not.toBe(oldKeyId);

      for (const origin of [firstOrigin, secondOrigin]) {
        const overlapKeys = await jwks(origin, issuer);
        expect(overlapKeys.map(({ kid }) => kid)).toEqual([newKeyId, oldKeyId]);
        expect(overlapKeys.every((key) => !("d" in key))).toBe(true);
        expect(verifiesWith(oldToken, overlapKeys)).toBe(true);
      }
      const newToken = await issueClientCredentialsToken({
        audience,
        clientId: "oauth-live-client",
        clientSecret,
        issuer,
        workerOrigin: secondOrigin,
      });
      sensitiveValues.push(newToken);
      for (const worker of workers) worker.rememberSensitive(newToken);
      expect(tokenHeader(newToken).kid).toBe(newKeyId);

      await first!.command("signing-key-revoke", {
        idempotencyKey: "oauth-live-old-key-revocation",
        keyId: oldKeyId,
      });
      for (const origin of [firstOrigin, secondOrigin]) {
        const currentKeys = await jwks(origin, issuer);
        expect(currentKeys.map(({ kid }) => kid)).toEqual([newKeyId]);
        expect(verifiesWith(oldToken, currentKeys)).toBe(false);
        expect(verifiesWith(newToken, currentKeys)).toBe(true);
      }

      await first!.command("oauth-client-revoke", {
        clientId: "oauth-live-client",
        idempotencyKey: "oauth-live-client-revocation",
      });
      for (const origin of [firstOrigin, secondOrigin]) {
        expect((await responseStatus(origin, authorization)).status).toBe(400);
        const tokenResponse = await responseStatus(
          origin,
          `${new URL(issuer).pathname.replace(/\/$/u, "")}/token`,
          {
            method: "POST",
            headers: {
              authorization: `Basic ${Buffer.from(
                `oauth-live-client:${clientSecret}`,
              ).toString("base64")}`,
              "content-type": "application/x-www-form-urlencoded",
            },
            body: new URLSearchParams({
              grant_type: "client_credentials",
              resource: audience,
              scope: "api:read",
            }),
          },
        );
        expect(tokenResponse.status).toBe(401);
      }
    } finally {
      await Promise.all(workers.map((worker) => worker.close()));
      resultProtectionKey.fill(0);
      if (setup.isInitialized) await setup.destroy();
      await fixture.dispose();
    }
  }, 60_000);
});
