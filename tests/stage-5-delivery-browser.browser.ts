import { createDefaultIdentityService } from "../packages/auth/dist/index.js";
import {
  createOutboxFailureMetadata,
  requireOrganizationContext,
} from "../packages/core/dist/index.js";
import {
  runAgentBrowserSmoke,
  startOwnedProcess,
  usingOwnedProcess,
} from "../packages/testing/dist/index.js";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmOutboxRepository,
  createTypeOrmTenancyRepositories,
} from "../packages/typeorm/dist/index.js";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DataSource } from "../packages/typeorm/node_modules/typeorm/index.js";

const repositoryRoot = resolve(import.meta.dirname, "..");
const packageDirectory = join(repositoryRoot, "apps", "reference-next");

async function availablePort() {
  const server = createServer();
  return new Promise<number>((resolvePort, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("Stage 5 browser port allocation failed."));
        return;
      }
      server.close((error) => (
        error === undefined ? resolvePort(address.port) : reject(error)
      ));
    });
  });
}

async function seed(databasePath: string, credentialProtectionKey: Uint8Array) {
  const configuration = createReserbaseDataSourceConfiguration(
    createDatabaseNamespace({ dialect: "sqlite" }),
  );
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database: databasePath,
    entities: [...configuration.entities],
    migrations: [...configuration.migrations],
  });
  await dataSource.initialize();
  try {
    await dataSource.runMigrations();
    const organizationId = "stage-five-browser-organization";
    const principalId = "stage-five-browser-admin";
    const permissionIds = Object.freeze([
      "reserbase.waitlist.manage",
      "reserbase.webhook.read",
      "reserbase.webhook.manage",
      "reserbase.payment.manage",
      "reserbase.refund.manage",
      "reserbase.notification.read",
      "reserbase.notification.manage",
      "reserbase.provider.read",
      "reserbase.dead-letter.read",
      "reserbase.dead-letter.manage",
    ]);
    const context = requireOrganizationContext({
      principal: { kind: "principal", principalId },
      organizationId,
      locale: "en",
      timeZone: "UTC",
      permissions: permissionIds.map((permissionId) => ({ permissionId })),
      requestId: "stage-five-browser-seed",
    });
    const tenancy = createTypeOrmTenancyRepositories(dataSource);
    await tenancy.systemOrganizations.insert({
      organizationId,
      displayName: "Stage 5 Browser Organization",
      state: "ACTIVE",
    });
    await dataSource.getRepository("ReserbasePrincipal").insert({
      principalId,
      kind: "principal",
    });
    await tenancy.memberships.insert(context, {
      assignedScopeNodeIds: [],
      membershipId: "stage-five-browser-membership",
      permissionIds,
      principalId,
      roles: ["ORG_ADMIN"],
      state: "ACTIVE",
    });
    const session = await createDefaultIdentityService({
      credentialProtectionKey,
      dataSource,
    }).issueSession({
      expiresInSeconds: 600,
      organizationId,
      permissionVersion: 0,
      principalId,
      source: "PASSWORD",
    });
    const outbox = createTypeOrmOutboxRepository(dataSource);
    await outbox.append({
      schemaVersion: 1,
      eventId: "stage-five-browser-dead-letter",
      eventType: "booking.created",
      scope: { kind: "ORGANIZATION", organizationId },
      aggregate: { type: "booking", id: "stage-five-browser-booking" },
      payload: { state: "COMMITTED" },
      jobId: "delivery.stage-five-browser",
      attemptLimit: 1,
    });
    const [claimed] = await outbox.claim({
      jobId: "delivery.stage-five-browser",
      batchSize: 1,
      attemptLimit: 1,
      leaseOwner: "stage-five-browser-worker",
      leaseDurationSeconds: 30,
    });
    await outbox.retry({
      eventId: claimed!.eventId,
      leaseOwner: "stage-five-browser-worker",
      leaseToken: claimed!.leaseToken,
      failure: createOutboxFailureMetadata("CLASSIFIED_PERMANENT_JOB_ERROR"),
      retryDelaySeconds: 0,
    });
    return Object.freeze({
      organizationId,
      sessionToken: session.token,
    });
  } finally {
    await dataSource.destroy();
  }
}

async function readReplayedRecord(databasePath: string) {
  const configuration = createReserbaseDataSourceConfiguration(
    createDatabaseNamespace({ dialect: "sqlite" }),
  );
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database: databasePath,
    entities: [...configuration.entities],
    migrations: [...configuration.migrations],
  });
  await dataSource.initialize();
  try {
    return await dataSource.getRepository("ReserbaseOutboxRecord").findOneByOrFail({
      eventId: "stage-five-browser-dead-letter",
    });
  } finally {
    await dataSource.destroy();
  }
}

const temporaryDirectory = await mkdtemp(join(tmpdir(), "reserbase-stage-five-browser-"));
const databasePath = join(temporaryDirectory, "delivery.sqlite");
const credentialProtectionKey = randomBytes(32);
const csrfToken = randomBytes(32).toString("base64url");
const seeded = await seed(databasePath, credentialProtectionKey);
const port = await availablePort();
const origin = `http://127.0.0.1:${port}`;
const child = await startOwnedProcess({
  command: "pnpm",
  args: ["start", "--hostname", "127.0.0.1", "--port", String(port)],
  cwd: packageDirectory,
  environment: {
    ...process.env,
    NEXT_TELEMETRY_DISABLED: "1",
    RESERBASE_CREDENTIAL_PROTECTION_KEY: Buffer.from(
      credentialProtectionKey,
    ).toString("base64url"),
    RESERBASE_DATABASE_PATH: databasePath,
    RESERBASE_PUBLIC_ORIGIN: origin,
  },
  listenerPaths: [origin],
});
let browserReplaySucceeded = false;
let browserReplayEvidence = "";

try {
  await usingOwnedProcess(child, async () => {
    await child.waitUntilReady(async (signal) => {
      try {
        const response = await fetch(`${origin}/api/reserbase/health`, { signal });
        await response.body?.cancel();
        return response.ok;
      } catch {
        return false;
      }
    }, {
      description: "Stage 5 reference production host",
      timeoutMs: 30_000,
    });
    const browserEvidence = await runAgentBrowserSmoke({
      origin,
      expectedSnapshotText: "Replay dead letter",
      sessionPrefix: "reserbase-stage-five-delivery",
      sensitiveValues: [seeded.sessionToken, csrfToken],
      interactionCommands: [
        [
          "cookies",
          "set",
          "__Host-reserbase_session",
          seeded.sessionToken,
          "--url",
          origin,
          "--httpOnly",
          "--secure",
          "--path",
          "/",
          "--sameSite",
          "Lax",
        ],
        [
          "cookies",
          "set",
          "__Host-reserbase.csrf",
          csrfToken,
          "--url",
          origin,
          "--httpOnly",
          "--secure",
          "--path",
          "/",
          "--sameSite",
          "Lax",
        ],
        ["open", `${origin}/admin/reserbase/dead-letters`],
        ["wait", "1000"],
        ["fill", "input[name=eventId]", "stage-five-browser-dead-letter"],
        ["check", "input[name=confirmed]"],
        ["click", "button[type=submit]"],
        ["wait", "1000"],
        [
          "eval",
          "(() => ({ evidence: { caseId: 'STAGE5-REPLAY', status: document.body.innerText.includes('AVAILABLE') ? 200 : 500 } }))()",
        ],
      ],
    });
    browserReplaySucceeded = JSON.stringify(browserEvidence.batch.value).includes(
      '"caseId":"STAGE5-REPLAY","status":200',
    );
    browserReplayEvidence = browserEvidence.batch.stdout;
  });
  const replayed = await readReplayedRecord(databasePath);
  if (
    !browserReplaySucceeded
    || replayed.state !== "AVAILABLE"
    || replayed.cycleAttemptCount !== 0
    || replayed.leaseOwner !== null
    || replayed.leaseToken !== null
  ) {
    throw new Error(
      `Browser replay was not observable and durable: ${browserReplayEvidence}; record=${JSON.stringify(replayed)}`,
    );
  }
} finally {
  await rm(temporaryDirectory, { recursive: true, force: true });
}

process.stdout.write(
  "Stage 5 delivery administration browser verification passed with agent-browser.\n",
);
