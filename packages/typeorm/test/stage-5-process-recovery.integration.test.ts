import { fork } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createDatabaseFixture, type DatabaseFixtureDialect } from "@reserbase/testing";
import { afterEach, describe, expect, test } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmOutboxRepository,
  createTypeOrmTenancyRepositories,
} from "../src/index.js";

const dialect = (process.env.RESERBASE_STAGE5_PROCESS_DIALECT ?? "sqlite") as
  DatabaseFixtureDialect;
if (!(["postgres", "mysql", "sqlite"] as const).includes(dialect)) {
  throw new TypeError("RESERBASE_STAGE5_PROCESS_DIALECT is invalid.");
}

const children = new Set<ReturnType<typeof fork>>();

afterEach(async () => {
  await Promise.all([...children].map(async (child) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill("SIGKILL");
    await exited;
  }));
  children.clear();
});

function namespaceConfig(databaseName: string) {
  if (dialect === "postgres") {
    return { dialect, schema: "stage_five_process" } as const;
  }
  if (dialect === "mysql") {
    return { dialect, database: databaseName } as const;
  }
  return { dialect, tablePrefix: "stage_five_process_" } as const;
}

async function interrupt(input: Readonly<{
  databaseName: string;
  namespaceDatabaseName: string;
  phase: "BEFORE_COMMIT" | "AFTER_COMMIT" | "AFTER_CLAIM";
  eventId: string;
  leaseOwner: string;
  jobId: string;
}>) {
  const workerPath = fileURLToPath(new URL(
    "../../testing/src/stage-5/process-interruption-worker.mjs",
    import.meta.url,
  ));
  const adapterUrl = pathToFileURL(fileURLToPath(new URL("../dist/index.js", import.meta.url))).href;
  const child = fork(workerPath, [], {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  children.add(child);
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk) => {
    stderr = `${stderr}${String(chunk)}`.slice(-8_192);
  });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const ready = new Promise<void>((resolve, reject) => {
      child.on("message", (message) => {
        const result = message as { type?: string; error?: string };
        if (result.type === "ready") resolve();
        if (result.type === "error") reject(new Error(result.error));
      });
      child.once("error", reject);
      child.once("exit", (code, signal) => reject(new Error(
        `Stage 5 interruption worker exited early (${code ?? signal ?? "unknown"}). ${stderr}`,
      )));
    });
    child.send({
      type: "run",
      adapterUrl,
      dialect,
      databaseName: input.databaseName,
      namespace: namespaceConfig(input.namespaceDatabaseName),
      phase: input.phase,
      eventId: input.eventId,
      organizationId: "organization-stage-five-process",
      leaseOwner: input.leaseOwner,
      jobId: input.jobId,
      attemptLimit: 2,
    });
    const timedOut = new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => reject(new Error(
        `Stage 5 interruption worker timed out. ${stderr}`,
      )), 15_000);
    });
    await Promise.race([ready, timedOut]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.kill("SIGKILL");
      await exited;
    }
    children.delete(child);
  }
}

describe(`Stage 5 ${dialect} process interruption recovery`, () => {
  test("recovers committed work and exhausts expired leases across processes", async () => {
    const fixture = await createDatabaseFixture(dialect);
    const namespace = createDatabaseNamespace(namespaceConfig(
      fixture.namespaceDatabaseName,
    ));
    const configuration = createReserbaseDataSourceConfiguration(namespace);
    const dataSource = fixture.createDataSource(configuration);
    try {
      await dataSource.initialize();
      await dataSource.runMigrations();
      await createTypeOrmTenancyRepositories(dataSource).systemOrganizations.insert({
        organizationId: "organization-stage-five-process",
        displayName: "Stage 5 process organization",
        state: "ACTIVE",
      });
      const common = {
        databaseName: fixture.databaseName,
        namespaceDatabaseName: fixture.namespaceDatabaseName,
        leaseOwner: "append-worker",
        jobId: "delivery.process-append",
      } as const;
      await interrupt({ ...common, phase: "BEFORE_COMMIT", eventId: "before-commit" });
      await expect(dataSource.getRepository("ReserbaseOutboxRecord").countBy({
        eventId: "before-commit",
      })).resolves.toBe(0);
      await interrupt({ ...common, phase: "AFTER_COMMIT", eventId: "after-commit" });
      await expect(dataSource.getRepository("ReserbaseOutboxRecord").countBy({
        eventId: "after-commit",
      })).resolves.toBe(1);

      const outbox = createTypeOrmOutboxRepository(dataSource);
      await outbox.append({
        schemaVersion: 1,
        eventId: "crash-claim",
        eventType: "booking.created",
        scope: {
          kind: "ORGANIZATION",
          organizationId: "organization-stage-five-process",
        },
        aggregate: { type: "booking", id: "booking-crash-claim" },
        payload: { state: "COMMITTED" },
        jobId: "delivery.process-claim",
        attemptLimit: 2,
      });
      for (const leaseOwner of ["claim-worker-one", "claim-worker-two"]) {
        await interrupt({
          databaseName: fixture.databaseName,
          namespaceDatabaseName: fixture.namespaceDatabaseName,
          phase: "AFTER_CLAIM",
          eventId: "crash-claim",
          leaseOwner,
          jobId: "delivery.process-claim",
        });
        await dataSource.getRepository("ReserbaseOutboxRecord").update(
          { eventId: "crash-claim" },
          { leaseExpiresAt: new Date("2000-01-01T00:00:00.000Z") },
        );
      }
      await expect(outbox.claim({
        jobId: "delivery.process-claim",
        batchSize: 1,
        attemptLimit: 2,
        leaseOwner: "after-limit-worker",
        leaseDurationSeconds: 30,
      })).resolves.toEqual([]);
      await expect(dataSource.getRepository("ReserbaseOutboxRecord").findOneByOrFail({
        eventId: "crash-claim",
      })).resolves.toMatchObject({
        state: "DEAD_LETTER",
        attemptCount: 2,
        cycleAttemptCount: 2,
      });
      expect((await outbox.listAttempts("crash-claim")).map((attempt) => ({
        attemptNumber: attempt.attemptNumber,
        errorCode: attempt.errorCode,
        outcome: attempt.outcome,
      }))).toEqual([
        { attemptNumber: 1, errorCode: "LEASE_EXPIRED", outcome: "RETRY" },
        { attemptNumber: 2, errorCode: "LEASE_EXPIRED", outcome: "DEAD_LETTER" },
      ]);
    } finally {
      if (dataSource.isInitialized) await dataSource.destroy();
      await fixture.dispose();
    }
  }, 60_000);
});
