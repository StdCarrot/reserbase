import * as core from "@reserbase/core";
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createDatabaseFixture } from "@reserbase/testing";
import { DataSource } from "typeorm";
import { afterEach, describe, expect, test } from "vitest";

import * as adapter from "../src/index.js";

const openDataSources = new Set<DataSource>();

async function sourceFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...await sourceFiles(path));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(path);
    }
  }
  return files.sort();
}

async function calculateSourceDigest(packageDirectory: string) {
  const sourceDirectory = join(packageDirectory, "src");
  const hash = createHash("sha256");
  const inputs = [
    join(packageDirectory, "package.json"),
    join(packageDirectory, "tsconfig.json"),
    join(packageDirectory, "../../tsconfig.base.json"),
    ...await sourceFiles(sourceDirectory),
  ].sort();
  for (const path of inputs) {
    hash.update(relative(packageDirectory, path).replaceAll("\\", "/"));
    hash.update("\0");
    hash.update(await readFile(path));
    hash.update("\0");
  }
  return hash.digest("hex");
}

async function requireCurrentSourceDigest(
  packageDirectory: string,
  packageName: string,
) {
  const digestPath = join(packageDirectory, "dist", ".source-digest");
  let buildDigest: string;
  try {
    buildDigest = (await readFile(digestPath, "utf8")).trim();
  } catch {
    throw new Error(
      `Outbox interruption verification requires a source digest for ${packageName}.`,
    );
  }
  if (buildDigest !== await calculateSourceDigest(packageDirectory)) {
    throw new Error(
      `Outbox interruption verification refuses a stale ${packageName} source digest.`,
    );
  }
}

async function requireFreshTypeOrmChildBuild() {
  await requireCurrentSourceDigest(
    fileURLToPath(new URL("../", import.meta.url)),
    "@reserbase/typeorm",
  );
  await requireCurrentSourceDigest(
    fileURLToPath(new URL("../../core/", import.meta.url)),
    "@reserbase/core",
  );
}

afterEach(async () => {
  for (const dataSource of openDataSources) {
    if (dataSource.isInitialized) await dataSource.destroy();
  }
  openDataSources.clear();
});

async function fixture() {
  const namespace = adapter.createDatabaseNamespace({
    dialect: "sqlite",
    tablePrefix: "outbox_",
  });
  const configuration = adapter.createReserbaseDataSourceConfiguration(namespace);
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database: ":memory:",
    entities: [...configuration.entities],
    migrations: [...configuration.migrations],
  });
  openDataSources.add(dataSource);
  await dataSource.initialize();
  await dataSource.runMigrations();
  await adapter.createTypeOrmTenancyRepositories(dataSource)
    .systemOrganizations.insert({
      organizationId: "organization-a",
      displayName: "Organization A",
      state: "ACTIVE",
    });
  return dataSource;
}

function event(eventId: string, availableDelaySeconds = 0, jobId = "delivery.dispatch") {
  return {
    schemaVersion: 1,
    eventId,
    eventType: "booking.created",
    scope: { kind: "ORGANIZATION" as const, organizationId: "organization-a" },
    aggregate: { type: "booking", id: `booking-${eventId}` },
    payload: { status: "PENDING" },
    jobId,
    availableDelaySeconds,
    attemptLimit: 2,
  };
}

describe("transactional outbox repository", () => {
  test("deduplicates an identical append after retry reschedules the row", async () => {
    const dataSource = await fixture();
    const repository = adapter.createTypeOrmOutboxRepository(dataSource);
    const input = event("retried-event");
    await repository.append(input);
    const [claim] = await repository.claim({
      jobId: input.jobId, batchSize: 1, leaseOwner: "worker", leaseDurationSeconds: 30, attemptLimit: 2,
    });
    const retried = await repository.retry({
      ...claim!,
      failure: core.createOutboxFailureMetadata("CLASSIFIED_TRANSIENT_JOB_ERROR"),
      retryDelaySeconds: 10,
    });
    await expect(repository.append(input)).resolves.toEqual(retried);
    await expect(repository.append({ ...input, availableDelaySeconds: 10 })).rejects.toMatchObject({
      code: "OUTBOX_EVENT_CONFLICT",
    });
  });

  test("migrates stored delays and reverses without removing outbox records", async () => {
    const dataSource = await fixture();
    const namespace = adapter.createDatabaseNamespace({ dialect: "sqlite", tablePrefix: "outbox_" });
    const Migration = adapter.createReserbaseDataSourceConfiguration(namespace).migrations
      .find((constructor) => constructor.name === "OutboxOriginalDelay0000000000024")!;
    const migration = new Migration();
    const runner = dataSource.createQueryRunner();
    try {
      const repository = adapter.createTypeOrmOutboxRepository(dataSource);
      await repository.append(event("legacy-queued", 12));
      await repository.append(event("legacy-retried"));
      const [claim] = await repository.claim({
        jobId: "delivery.dispatch", batchSize: 1, leaseOwner: "worker", leaseDurationSeconds: 30, attemptLimit: 2,
      });
      await repository.retry({
        ...claim!,
        failure: core.createOutboxFailureMetadata("CLASSIFIED_TRANSIENT_JOB_ERROR"),
        retryDelaySeconds: 13,
      });
      await migration.down(runner);
      await expect(runner.query(
        "SELECT event_id FROM outbox_outbox_record ORDER BY event_id",
      )).resolves.toEqual([{ event_id: "legacy-queued" }, { event_id: "legacy-retried" }]);
      await migration.up(runner);
      await expect(runner.query(
        "SELECT original_delay_seconds FROM outbox_outbox_record ORDER BY event_id",
      )).resolves.toEqual([{ original_delay_seconds: 12 }, { original_delay_seconds: null }]);
      await expect(repository.append(event("legacy-queued", 1))).rejects.toMatchObject({ code: "OUTBOX_EVENT_CONFLICT" });
      await expect(repository.append(event("legacy-retried"))).resolves.toMatchObject({ state: "AVAILABLE", attemptCount: 1 });
    } finally {
      await runner.release();
    }
  });

  test("rejects a newer build marker when its source content digest differs", async () => {
    const fixtureDirectory = await mkdtemp(join(
      tmpdir(),
      "reserbase-source-digest-",
    ));
    const packageDirectory = join(fixtureDirectory, "packages", "fixture");
    try {
      const sourceDirectory = join(packageDirectory, "src");
      const buildDirectory = join(packageDirectory, "dist");
      await mkdir(sourceDirectory, { recursive: true });
      await mkdir(buildDirectory);
      await writeFile(
        join(fixtureDirectory, "tsconfig.base.json"),
        "{\"compilerOptions\":{\"strict\":true}}\n",
      );
      await writeFile(join(packageDirectory, "package.json"), "{}\n");
      await writeFile(join(packageDirectory, "tsconfig.json"), "{}\n");
      const sourcePath = join(sourceDirectory, "index.ts");
      const digestPath = join(buildDirectory, ".source-digest");
      await writeFile(sourcePath, "export const value = 'current';\n");
      await writeFile(digestPath, `${"0".repeat(64)}\n`);
      const now = Date.now() / 1_000;
      await utimes(sourcePath, now - 60, now - 60);
      await utimes(digestPath, now, now);

      await expect(requireCurrentSourceDigest(packageDirectory, "fixture"))
        .rejects.toThrow("stale fixture source digest");
    } finally {
      await rm(fixtureDirectory, { recursive: true, force: true });
    }
  });

  test("survives real process interruption only after the database commit", async () => {
    const databaseFixture = await createDatabaseFixture("sqlite");
    const tablePrefix = "outbox_interrupt_";
    const namespace = adapter.createDatabaseNamespace({ dialect: "sqlite", tablePrefix });
    const configuration = adapter.createReserbaseDataSourceConfiguration(namespace);
    const dataSource = databaseFixture.createDataSource(configuration);
    openDataSources.add(dataSource);
    try {
      await dataSource.initialize();
      await dataSource.runMigrations();
      await adapter.createTypeOrmTenancyRepositories(dataSource).systemOrganizations.insert({
        organizationId: "organization-a",
        displayName: "Organization A",
        state: "ACTIVE",
      });
      const interrupt = async (phase: "BEFORE_COMMIT" | "AFTER_COMMIT" | "AFTER_CLAIM", eventId: string, leaseOwner = "worker-crash") => {
        await requireFreshTypeOrmChildBuild();
        const workerPath = fileURLToPath(new URL("./fixtures/outbox-interruption-worker.mjs", import.meta.url));
        const child = fork(workerPath, [], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
        let stderr = "";
        let timeout: ReturnType<typeof setTimeout> | undefined;
        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
        try {
          const ready = new Promise<void>((resolve, reject) => {
            child.on("message", (message) => {
              const value = message as { type?: string; error?: string };
              if (value.type === "ready") resolve();
              if (value.type === "error") reject(new Error(value.error));
            });
            child.once("error", reject);
            child.once("exit", (code, signal) => reject(new Error(
              `Outbox interruption worker exited before readiness (${code ?? signal ?? "unknown"}). ${stderr}`,
            )));
          });
          child.send({ type: "run", database: databaseFixture.databaseName, tablePrefix, phase, eventId, attemptLimit: 2, leaseOwner, jobId: phase === "AFTER_CLAIM" ? "delivery.crash" : "delivery.interruption-append" });
          const timedOut = new Promise<never>((_resolve, reject) => {
            timeout = setTimeout(() => reject(new Error(
              `Outbox interruption worker timed out. ${stderr}`,
            )), 10_000);
          });
          await Promise.race([ready, timedOut]);
        } finally {
          if (timeout !== undefined) clearTimeout(timeout);
          if (child.exitCode === null && child.signalCode === null) {
            const exited = new Promise<void>((resolve) => (
              child.once("exit", () => resolve())
            ));
            child.kill("SIGKILL");
            await exited;
          }
        }
      };
      await interrupt("BEFORE_COMMIT", "before-commit");
      await expect(dataSource.getRepository("ReserbaseOutboxRecord").countBy({ eventId: "before-commit" })).resolves.toBe(0);
      await interrupt("AFTER_COMMIT", "after-commit");
      await expect(dataSource.getRepository("ReserbaseOutboxRecord").countBy({ eventId: "after-commit" })).resolves.toBe(1);
      await dataSource.transaction((manager) => adapter.createTypeOrmOutboxRepository(dataSource, manager).append(event("crash-claim", 0, "delivery.crash")));
      await interrupt("AFTER_CLAIM", "crash-claim", "worker-crash-1");
      await expect(dataSource.getRepository("ReserbaseOutboxRecord").findOneByOrFail({ eventId: "crash-claim" })).resolves.toMatchObject({ state: "LEASED", attemptCount: 1, cycleAttemptCount: 1 });
      await dataSource.getRepository("ReserbaseOutboxRecord").update({ eventId: "crash-claim" }, { leaseExpiresAt: new Date("2000-01-01T00:00:00.000Z") });
      await interrupt("AFTER_CLAIM", "crash-claim", "worker-crash-2");
      await dataSource.getRepository("ReserbaseOutboxRecord").update({ eventId: "crash-claim" }, { leaseExpiresAt: new Date("2000-01-01T00:00:00.000Z") });
      await expect(adapter.createTypeOrmOutboxRepository(dataSource).claim({ jobId: "delivery.crash", batchSize: 1, attemptLimit: 2, leaseOwner: "worker-after-limit", leaseDurationSeconds: 30 })).resolves.toEqual([]);
      await expect(dataSource.getRepository("ReserbaseOutboxRecord").findOneByOrFail({ eventId: "crash-claim" })).resolves.toMatchObject({ state: "DEAD_LETTER", attemptCount: 2, cycleAttemptCount: 2 });
      expect((await adapter.createTypeOrmOutboxRepository(dataSource).listAttempts("crash-claim")).map(({ attemptNumber, classification, errorCode, outcome }) => ({ attemptNumber, classification, errorCode, outcome }))).toEqual([
        { attemptNumber: 1, classification: "TRANSIENT", errorCode: "LEASE_EXPIRED", outcome: "RETRY" },
        { attemptNumber: 2, classification: "TRANSIENT", errorCode: "LEASE_EXPIRED", outcome: "DEAD_LETTER" },
      ]);
    } finally {
      if (dataSource.isInitialized) await dataSource.destroy();
      openDataSources.delete(dataSource);
      await databaseFixture.dispose();
    }
  }, 30_000);

  test("commits and rolls back the outbox row with its business transaction", async () => {
    const dataSource = await fixture();
    await dataSource.transaction(async (manager) => {
      await adapter.createTypeOrmOutboxRepository(dataSource, manager)
        .append(event("event-committed"));
    });
    await expect(dataSource.transaction(async (manager) => {
      await adapter.createTypeOrmOutboxRepository(dataSource, manager)
        .append(event("event-rolled-back"));
      throw new Error("rollback probe");
    })).rejects.toThrow("rollback probe");

    const repository = adapter.createTypeOrmOutboxRepository(dataSource);
    const claimed = await repository.claim({
      batchSize: 10,
      attemptLimit: 3,
      jobId: "delivery.dispatch",
      leaseOwner: "worker-a",
      leaseDurationSeconds: 30,
    });
    expect(claimed.map(({ eventId }) => eventId)).toEqual(["event-committed"]);
  });

  test("returns authoritative availability without echoing the append delay", async () => {
    const dataSource = await fixture();
    const repository = adapter.createTypeOrmOutboxRepository(dataSource);
    const appended = await repository.append(event("delayed-result", 90));

    expect("availableDelaySeconds" in appended).toBe(false);
    expect(Date.parse(appended.availableAt) - Date.parse(appended.occurredAt))
      .toBe(90_000);
  });

  test("rejects duplicate event identifiers with different schema or availability semantics", async () => {
    const dataSource = await fixture();
    const repository = adapter.createTypeOrmOutboxRepository(dataSource);
    const original = await repository.append(event("semantic-conflict", 90));
    await expect(repository.append(event("semantic-conflict", 90)))
      .resolves.toMatchObject({ availableAt: original.availableAt });
    await expect(repository.append({
      ...event("semantic-conflict", 90),
      schemaVersion: 2,
    })).rejects.toMatchObject({ code: "OUTBOX_EVENT_CONFLICT" });
    await expect(repository.append(event("semantic-conflict", 91)))
      .rejects.toMatchObject({ code: "OUTBOX_EVENT_CONFLICT" });
    await expect(dataSource.getRepository("ReserbaseOutboxRecord").count())
      .resolves.toBe(1);
  });

  test("claims in canonical order, fences stale workers, retries, and dead-letters", async () => {
    const dataSource = await fixture();
    await dataSource.transaction(async (manager) => {
      const repository = adapter.createTypeOrmOutboxRepository(dataSource, manager);
      await repository.append(event("event-b"));
      await repository.append(event("event-a"));
      const canonicalInstant = new Date("2026-07-29T00:00:00.000Z");
      for (const eventId of ["event-a", "event-b"]) {
        await manager.getRepository("ReserbaseOutboxRecord").update(
          { eventId },
          { availableAt: canonicalInstant, createdAt: canonicalInstant },
        );
      }
    });
    const repository = adapter.createTypeOrmOutboxRepository(dataSource);
    const first = await repository.claim({
      batchSize: 1,
      attemptLimit: 3,
      jobId: "delivery.dispatch",
      leaseOwner: "worker-a",
      leaseDurationSeconds: 30,
    });
    expect(first).toHaveLength(1);
    expect(first[0]?.eventId).toBe("event-a");
    await expect(repository.complete({
      eventId: first[0]!.eventId,
      leaseOwner: "worker-b",
      leaseToken: first[0]!.leaseToken,
    })).rejects.toMatchObject({ code: "OUTBOX_LEASE_LOST" });
    const retry = await repository.retry({
      eventId: first[0]!.eventId,
      leaseOwner: "worker-a",
      leaseToken: first[0]!.leaseToken,
      failure: core.createOutboxFailureMetadata(
        "CLASSIFIED_TRANSIENT_JOB_ERROR",
      ),
      retryDelaySeconds: 0,
    });
    expect(retry.state).toBe("AVAILABLE");
    const unrelated = await repository.claim({
      batchSize: 1,
      attemptLimit: 3,
      jobId: "delivery.dispatch",
      leaseOwner: "worker-b",
      leaseDurationSeconds: 30,
    });
    expect(unrelated[0]?.eventId).toBe("event-b");
    await repository.complete({
      eventId: unrelated[0]!.eventId,
      leaseOwner: "worker-b",
      leaseToken: unrelated[0]!.leaseToken,
    });
    const second = await repository.claim({
      batchSize: 1,
      attemptLimit: 3,
      jobId: "delivery.dispatch",
      leaseOwner: "worker-b",
      leaseDurationSeconds: 30,
    });
    expect(second[0]?.attemptNumber).toBe(2);
    const dead = await repository.retry({
      eventId: second[0]!.eventId,
      leaseOwner: "worker-b",
      leaseToken: second[0]!.leaseToken,
      failure: core.createOutboxFailureMetadata(
        "CLASSIFIED_PERMANENT_JOB_ERROR",
      ),
      retryDelaySeconds: 0,
    });
    expect(dead.state).toBe("DEAD_LETTER");
    expect((await repository.listAttempts("event-a")).map(({ attemptNumber }) => attemptNumber))
      .toEqual([1, 2]);
  });

  test("merges eligibility branches with locale-independent event ordering", async () => {
    const dataSource = await fixture();
    const repository = adapter.createTypeOrmOutboxRepository(dataSource);
    await repository.append(event("ä-leased", 0, "delivery.ordering"));
    const [leased] = await repository.claim({
      batchSize: 1,
      attemptLimit: 3,
      jobId: "delivery.ordering",
      leaseOwner: "ordering-stale",
      leaseDurationSeconds: 30,
    });
    expect(leased?.eventId).toBe("ä-leased");
    await repository.append(event("z-available", 0, "delivery.ordering"));
    const canonicalInstant = new Date("2000-01-01T00:00:00.000Z");
    await dataSource.getRepository("ReserbaseOutboxRecord").update(
      { eventId: "ä-leased" },
      {
        availableAt: canonicalInstant,
        createdAt: canonicalInstant,
        leaseExpiresAt: canonicalInstant,
      },
    );
    await dataSource.getRepository("ReserbaseOutboxRecord").update(
      { eventId: "z-available" },
      { availableAt: canonicalInstant, createdAt: canonicalInstant },
    );

    const [claimed] = await repository.claim({
      batchSize: 1,
      attemptLimit: 3,
      jobId: "delivery.ordering",
      leaseOwner: "ordering-current",
      leaseDurationSeconds: 30,
    });
    expect(claimed?.eventId).toBe("z-available");
  });

  test("uses state-partitioned bounded claim branches despite large history", async () => {
    const dataSource = await fixture();
    const repository = adapter.createTypeOrmOutboxRepository(dataSource);
    const historyInstant = new Date("2026-07-28T00:00:00.000Z");
    for (let index = 0; index < 40; index += 1) {
      const eventId = `history-${String(index).padStart(2, "0")}`;
      await repository.append(event(eventId));
      await dataSource.getRepository("ReserbaseOutboxRecord").update(
        { eventId },
        index % 2 === 0
          ? { state: "COMPLETED", completedAt: historyInstant }
          : { state: "DEAD_LETTER" },
      );
    }
    for (const eventId of ["active-a", "active-b", "active-c", "active-d"]) {
      await repository.append(event(eventId));
    }
    const metadata = dataSource.getMetadata("ReserbaseOutboxRecord");
    const claimIndex = metadata.indices.find(({ name }) => (
      name?.includes("ix_outbox_claim")
    ))!;
    const plan = await dataSource.query(
      `EXPLAIN QUERY PLAN SELECT * FROM "outbox_outbox_record"
       WHERE "job_id" = ? AND "state" = ? AND "available_at" <= ?
       ORDER BY "available_at", "created_at", "event_id" LIMIT 2`,
      ["delivery.dispatch", "AVAILABLE", "2100-01-01T00:00:00.000Z"],
    ) as Array<{ detail: string }>;
    expect(plan.map(({ detail }) => detail).join("\n")).toMatch(
      new RegExp(
        `USING INDEX ${claimIndex.name}.*job_id=\\? AND state=\\? AND available_at<\\?`,
        "iu",
      ),
    );

    const queries: string[] = [];
    const createQueryRunner = dataSource.createQueryRunner.bind(dataSource);
    dataSource.createQueryRunner = ((mode) => {
      const runner = createQueryRunner(mode);
      const query = runner.query.bind(runner);
      runner.query = (async (...arguments_: Parameters<typeof query>) => {
        queries.push(String(arguments_[0]));
        return query(...arguments_);
      }) as typeof runner.query;
      return runner;
    }) as typeof dataSource.createQueryRunner;
    const [firstClaim, secondClaim] = await Promise.all([
      repository.claim({
        batchSize: 2,
        attemptLimit: 2,
        jobId: "delivery.dispatch",
        leaseOwner: "history-worker-a",
        leaseDurationSeconds: 30,
      }),
      repository.claim({
        batchSize: 2,
        attemptLimit: 2,
        jobId: "delivery.dispatch",
        leaseOwner: "history-worker-b",
        leaseDurationSeconds: 30,
      }),
    ]);
    expect(firstClaim).toHaveLength(2);
    expect(secondClaim).toHaveLength(2);
    expect(new Set([...firstClaim, ...secondClaim].map(({ eventId }) => (
      eventId
    )))).toEqual(new Set(["active-a", "active-b", "active-c", "active-d"]));
    const eligibilityQueries = queries.filter((query) => (
      query.includes('FROM "outbox_outbox_record" "outbox"')
      && query.includes("ORDER BY")
    ));
    expect(new Set(eligibilityQueries)).toHaveLength(2);
    expect(eligibilityQueries.every((query) => query.includes("LIMIT 2")))
      .toBe(true);
    expect(eligibilityQueries.filter((query) => (
      query.includes('"outbox"."state" = ?')
      && query.includes('"outbox"."available_at" <= ?')
    )).length).toBeGreaterThanOrEqual(2);
    expect(eligibilityQueries.filter((query) => (
      query.includes('"outbox"."state" = ?')
      && query.includes('"outbox"."lease_expires_at" <= ?')
    )).length).toBeGreaterThanOrEqual(2);
  });

  test("rejects unbranded failure metadata before changing the lease or attempt", async () => {
    const dataSource = await fixture();
    await dataSource.transaction(async (manager) => {
      await adapter.createTypeOrmOutboxRepository(dataSource, manager)
        .append(event("raw-failure"));
    });
    const repository = adapter.createTypeOrmOutboxRepository(dataSource);
    const [claimed] = await repository.claim({
      batchSize: 1,
      attemptLimit: 2,
      jobId: "delivery.dispatch",
      leaseOwner: "worker-a",
      leaseDurationSeconds: 30,
    });

    await expect(repository.retry({
      eventId: claimed!.eventId,
      leaseOwner: claimed!.leaseOwner,
      leaseToken: claimed!.leaseToken,
      classification: "TRANSIENT",
      error: {
        code: "API_KEY_raw-provider-secret",
        message: "authorization Bearer raw-provider-secret",
      },
      retryDelaySeconds: 0,
    } as never)).rejects.toThrow(/library-created failure metadata/);

    await expect(dataSource.getRepository("ReserbaseOutboxRecord")
      .findOneByOrFail({ eventId: "raw-failure" }))
      .resolves.toMatchObject({
        state: "LEASED",
        leaseOwner: "worker-a",
        attemptCount: 1,
      });
    const attempts = await repository.listAttempts("raw-failure");
    expect(attempts).toMatchObject([{
      outcome: "STARTED",
      completedAt: null,
      classification: null,
      errorCode: null,
      errorMessage: null,
    }]);
    expect(JSON.stringify(attempts)).not.toContain("raw-provider-secret");
  });

  test("deduplicates stable event identifiers and requires authorized replay", async () => {
    const dataSource = await fixture();
    await dataSource.transaction(async (manager) => {
      const repository = adapter.createTypeOrmOutboxRepository(dataSource, manager);
      await repository.append(event("stable-event"));
      await repository.append(event("stable-event"));
    });
    const repository = adapter.createTypeOrmOutboxRepository(dataSource);
    const [claimed] = await repository.claim({
      batchSize: 1,
      attemptLimit: 3,
      jobId: "delivery.dispatch",
      leaseOwner: "worker-a",
      leaseDurationSeconds: 30,
    });
    await repository.retry({
      eventId: claimed!.eventId,
      leaseOwner: "worker-a",
      leaseToken: claimed!.leaseToken,
      failure: core.createOutboxFailureMetadata(
        "CLASSIFIED_PERMANENT_JOB_ERROR",
      ),
      retryDelaySeconds: 0,
    });
    const scope = core.createSystemOperationScope({
      principal: { kind: "principal", principalId: "admin-a" },
      requestId: "replay-request",
    });
    await expect(repository.replayDeadLetter(scope, "stable-event", async () => false))
      .rejects.toMatchObject({ code: "OUTBOX_REPLAY_FORBIDDEN" });
    await expect(repository.replayDeadLetter(scope, "stable-event", async () => true))
      .resolves.toMatchObject({ state: "AVAILABLE" });
    const [replayed] = await repository.claim({
      batchSize: 1,
      attemptLimit: 3,
      jobId: "delivery.dispatch",
      leaseOwner: "worker-replay",
      leaseDurationSeconds: 30,
    });
    expect(replayed?.attemptNumber).toBe(2);
    await repository.complete({ eventId: replayed!.eventId, leaseOwner: "worker-replay", leaseToken: replayed!.leaseToken });
    expect((await repository.listAttempts("stable-event")).map(({ attemptNumber, outcome }) => ({ attemptNumber, outcome }))).toEqual([
      { attemptNumber: 1, outcome: "DEAD_LETTER" },
      { attemptNumber: 2, outcome: "SUCCEEDED" },
    ]);
  });

  test("fences organization replay before evaluating an authorizer for another scope", async () => {
    const dataSource = await fixture();
    await adapter.createTypeOrmTenancyRepositories(dataSource).systemOrganizations.insert({ organizationId: "organization-b", displayName: "Organization B", state: "ACTIVE" });
    await dataSource.transaction(async (manager) => {
      await adapter.createTypeOrmOutboxRepository(dataSource, manager).append({
        ...event("other-tenant"),
        scope: { kind: "ORGANIZATION", organizationId: "organization-b" },
      });
    });
    const repository = adapter.createTypeOrmOutboxRepository(dataSource);
    const [claimed] = await repository.claim({ batchSize: 1, attemptLimit: 1, jobId: "delivery.dispatch", leaseOwner: "worker", leaseDurationSeconds: 30 });
    await repository.retry({
      eventId: claimed!.eventId,
      leaseOwner: "worker",
      leaseToken: claimed!.leaseToken,
      failure: core.createOutboxFailureMetadata(
        "CLASSIFIED_PERMANENT_JOB_ERROR",
      ),
      retryDelaySeconds: 0,
    });
    const trusted = core.requireOrganizationContext({
      principal: { kind: "principal", principalId: "admin-a" },
      organizationId: "organization-a",
      locale: "en",
      timeZone: "UTC",
      permissions: [],
      requestId: "tenant-replay",
    });
    let authorizerCalls = 0;
    await expect(repository.replayDeadLetter(
      core.createOrganizationOperationScope(trusted),
      "other-tenant",
      async () => { authorizerCalls += 1; return true; },
    )).rejects.toMatchObject({ code: "OUTBOX_DEAD_LETTER_NOT_FOUND" });
    expect(authorizerCalls).toBe(0);
  });

  test("rejects payloads over 16 KiB before writing", async () => {
    const dataSource = await fixture();
    await expect(dataSource.transaction(async (manager) => {
      await adapter.createTypeOrmOutboxRepository(dataSource, manager).append({
        ...event("oversized"),
        payload: { values: Array.from({ length: 5 }, () => "x".repeat(4_096)) },
      });
    })).rejects.toThrow(/16 KiB/);
  });

  test("rejects credential-bearing payload keys before writing", async () => {
    const dataSource = await fixture();
    await expect(dataSource.transaction(async (manager) => {
      await adapter.createTypeOrmOutboxRepository(dataSource, manager).append({
        ...event("sensitive"),
        payload: { nested: { accessToken: "must-not-persist" } },
      });
    })).rejects.toThrow(/sensitive key/);
    await expect(dataSource.getRepository("ReserbaseOutboxRecord").count()).resolves.toBe(0);
  });

  test.each([
    "authorization",
    "aｕthorization",
    "api_key",
    "privateKey",
    "signing-key",
    "smtpCredential",
    "paymentCredential",
    "renderedBody",
    "renderedHtml",
    "renderedText",
    "renderedMessage",
    "renderedContent",
    "body",
    "message",
    "html",
    "text",
    "html_body",
    "textBody",
    "message-body",
  ])("rejects outbox-specific sensitive payload key %s at any nesting depth", async (key) => {
    const dataSource = await fixture();
    await expect(dataSource.transaction((manager) => (
      adapter.createTypeOrmOutboxRepository(dataSource, manager).append({
        ...event(`sensitive-${key}`),
        payload: { envelope: [{ provider: { [key]: "must-not-persist" } }] },
      })
    ))).rejects.toThrow(/sensitive key/i);
    expect(await dataSource.getRepository("ReserbaseOutboxRecord").count()).toBe(0);
  });
});
