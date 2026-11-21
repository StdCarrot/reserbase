import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

import { configureInterruptionCheckpoints } from "../examples/shared/test/interruption-checkpoint.mjs";

for (const phase of ["BEFORE_COMMIT", "AFTER_COMMIT"] as const) {
  test(`pauses the selected booking transaction ${phase}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "reserbase-checkpoint-test-"));
    try {
      const keyDigest = createHash("sha256").update("booking-test").digest("hex");
      await writeFile(join(directory, "commit-arm.json"), JSON.stringify({ phase, keyDigest }));
      const calls: string[] = [];
      const source = {
        createQueryRunner() {
          return {
            async query(sql: string, _values?: unknown[]) {
              calls.push(sql);
            },
          };
        },
      };
      configureInterruptionCheckpoints(source, directory);
      const selected = source.createQueryRunner();
      const unrelated = source.createQueryRunner();
      const claim = 'INSERT INTO "rb_idempotency_record" ("operation_id", "key_digest") VALUES ($1, $2)';
      const complete = 'UPDATE "rb_idempotency_record" SET "status" = $1';
      await unrelated.query(claim, ["booking.create", "other-key"]);
      await unrelated.query(complete, ["COMPLETED"]);
      await unrelated.query("COMMIT");
      await selected.query(claim, ["booking.create", keyDigest]);
      await selected.query(complete, ["COMPLETED"]);
      void selected.query("COMMIT");
      await expect.poll(async () => JSON.parse(await readFile(join(directory, "commit-reached.json"), "utf8"))).toEqual({ phase, keyDigest, pid: process.pid });
      expect(calls.filter((sql) => sql === "COMMIT")).toHaveLength(phase === "BEFORE_COMMIT" ? 1 : 2);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test("injects only the armed transaction's first two commits", async () => {
  const directory = await mkdtemp(join(tmpdir(), "reserbase-contention-injection-"));
  try {
    const keyDigest = createHash("sha256").update("contention").digest("hex");
    await writeFile(join(directory, "contention-control.json"), JSON.stringify([{
      kind: "COMMIT",
      keyDigest,
      behavior: "FAIL_TRANSIENT",
      failures: 2,
    }]));
    const nativeCalls: string[] = [];
    const source = {
      options: { type: "postgres" },
      createQueryRunner() {
        return {
          async query(sql: string, _values?: unknown[]) { nativeCalls.push(sql); },
        };
      },
    };
    configureInterruptionCheckpoints(source, directory);
    const runner = source.createQueryRunner();
    const claim = 'INSERT INTO "rb_idempotency_record" ("key_digest") VALUES ($1)';
    const complete = 'UPDATE "rb_idempotency_record" SET "status" = $1';
    await runner.query(claim, ["unrelated-digest"]);
    await runner.query("COMMIT");
    for (let attempt = 1; attempt <= 3; attempt++) {
      await runner.query(claim, [keyDigest]);
      await runner.query(complete, ["COMPLETED"]);
      if (attempt <= 2) {
        await expect(runner.query("COMMIT")).rejects.toMatchObject({ code: "40P01" });
        await runner.query("ROLLBACK");
      } else {
        await runner.query("COMMIT");
      }
    }
    expect(nativeCalls.filter((sql) => sql === "COMMIT")).toHaveLength(2);
    const journal = (await readFile(join(directory, "contention-journal.jsonl"), "utf8"))
      .trim().split("\n").map((line) => JSON.parse(line));
    expect(journal).toEqual([
      { keyDigest, attempt: 1, transient: true },
      { keyDigest, attempt: 2, transient: true },
      { keyDigest, attempt: 3, transient: false },
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("records MySQL exclusive upserts in acquisition order for the armed transaction", async () => {
  const directory = await mkdtemp(join(tmpdir(), "reserbase-mysql-guard-checkpoint-"));
  try {
    const keyDigest = createHash("sha256").update("mysql-guards").digest("hex");
    await writeFile(join(directory, "contention-control.json"), JSON.stringify([{ kind: "GUARDS", keyDigest }]));
    const source = {
      options: { type: "mysql" },
      createQueryRunner() {
        return { async query(_sql: string, _values?: unknown[]) {} };
      },
    };
    configureInterruptionCheckpoints(source, directory);
    const runner = source.createQueryRunner();
    await runner.query("INSERT INTO \`example_database\`.\`idempotency_record\` VALUES (?)", [keyDigest]);
    const target = "stylist";
    await runner.query("SELECT * FROM \`example_database\`.\`inventory_guard\` FOR UPDATE", ["org", "RESOURCE", target, "2032-01-01"]);
    const upsert = "INSERT INTO \`example_database\`.\`inventory_guard\` VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE local_date = local_date";
    for (const date of ["2032-01-02", "2032-01-03"]) {
      await runner.query(upsert, ["org", "RESOURCE", target, date]);
    }
    await runner.query("COMMIT");
    expect(JSON.parse(await readFile(join(directory, "contention-journal.jsonl"), "utf8"))).toEqual({
      keyDigest,
      acquisitions: ["RESOURCE:stylist:2032-01-02", "RESOURCE:stylist:2032-01-03"],
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
