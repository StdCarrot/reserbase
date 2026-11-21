import { appendFile, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const wrapped = new WeakSet();

async function readArm(path) {
  let raw;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
  const arm = JSON.parse(raw);
  if (
    !["BEFORE_COMMIT", "AFTER_COMMIT"].includes(arm.phase)
    || !/^[a-f0-9]{64}$/u.test(arm.keyDigest)
  ) {
    throw new Error("Invalid booking interruption arm");
  }
  return arm;
}

async function readOptionalJson(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

function transientCode(dialect) {
  return dialect === "postgres" ? "40P01"
    : dialect === "mysql" ? "ER_LOCK_DEADLOCK"
      : "SQLITE_BUSY";
}

function guardKey(sql, parameters, dialect) {
  const insert = /^INSERT\s+INTO\s+\S*inventory_guard/iu.test(sql);
  const lock = dialect === "better-sqlite3" ? insert
    : dialect === "mysql" ? insert && /ON DUPLICATE KEY UPDATE\b/iu.test(sql)
      : /^SELECT\b/iu.test(sql) && /inventory_guard/iu.test(sql) && /FOR UPDATE\b/iu.test(sql);
  if (!lock || !Array.isArray(parameters)) return undefined;
  const index = parameters.findIndex((value) => value === "RESOURCE" || value === "RESOURCE_POOL");
  if (index < 0 || !/^\d{4}-\d{2}-\d{2}$/u.test(parameters[index + 2])) return undefined;
  return `${parameters[index]}:${parameters[index + 1]}:${parameters[index + 2]}`;
}

export function configureInterruptionCheckpoints(dataSource, directory) {
  if (typeof directory !== "string" || !isAbsolute(directory)) {
    throw new Error("An absolute interruption directory is required");
  }
  const armPath = join(directory, "commit-arm.json");
  const reachedPath = join(directory, "commit-reached.json");
  const controlPath = join(directory, "contention-control.json");
  const journalPath = join(directory, "contention-journal.jsonl");
  const checkpointPath = join(directory, "contention-checkpoint.json");
  const resumePath = join(directory, "contention-resume.json");
  const attempts = new Map();
  const dialect = dataSource.options?.type;
  const createQueryRunner = dataSource.createQueryRunner.bind(dataSource);

  dataSource.createQueryRunner = (...options) => {
    const runner = createQueryRunner(...options);
    if (wrapped.has(runner)) return runner;
    wrapped.add(runner);
    const query = runner.query.bind(runner);
    let arm;
    let completed = false;
    let contention;
    let acquisitions = [];

    async function journal(event) {
      await appendFile(journalPath, `${JSON.stringify(event)}\n`);
    }

    async function pauseAtCommit() {
      const pending = `${checkpointPath}.tmp`;
      await writeFile(pending, JSON.stringify({ keyDigest: contention.keyDigest, pid: process.pid }));
      await rename(pending, checkpointPath);
      const deadline = Date.now() + 25_000;
      while (Date.now() < deadline) {
        const resume = await readOptionalJson(resumePath);
        if (resume?.keyDigest === contention.keyDigest) return;
        await delay(15);
      }
      throw new Error("Contention checkpoint was not released before its deadline");
    }

    async function handleCommit() {
      if (contention?.kind !== "COMMIT" || !completed) return;
      if (contention.behavior === "PAUSE") {
        await pauseAtCommit();
        return;
      }
      const attempt = (attempts.get(contention.keyDigest) ?? 0) + 1;
      attempts.set(contention.keyDigest, attempt);
      const transient = attempt <= contention.failures;
      await journal({ keyDigest: contention.keyDigest, attempt, transient });
      if (transient) {
        throw Object.assign(new Error("Injected classified contention before commit"), {
          code: transientCode(dialect),
        });
      }
    }

    async function stopAtCommit() {
      const report = { ...arm, pid: process.pid };
      const pendingPath = join(directory, "commit-reached.tmp");
      await unlink(armPath);
      await writeFile(pendingPath, JSON.stringify(report), { flag: "wx" });
      await rename(pendingPath, reachedPath);
      // The owner terminates this process. No response can pass this barrier.
      await new Promise(() => {});
    }

    runner.query = async (sql, parameters, ...rest) => {
      if (/^COMMIT\s*;?$/iu.test(sql) && arm !== undefined && completed) {
        if (arm.phase === "BEFORE_COMMIT") await stopAtCommit();
        const result = await query(sql, parameters, ...rest);
        await stopAtCommit();
        return result;
      }

      const commit = /^COMMIT\s*;?$/iu.test(sql);
      const rollback = /^ROLLBACK\s*;?$/iu.test(sql);
      if (commit) await handleCommit();
      const result = await query(sql, parameters, ...rest);
      if (commit || rollback) {
        if (contention?.kind === "GUARDS") {
          await journal({ keyDigest: contention.keyDigest, acquisitions });
        }
        arm = undefined;
        contention = undefined;
        acquisitions = [];
        completed = false;
      } else if (/^INSERT\s+INTO\s+[^\s]*idempotency_record/iu.test(sql)
        && Array.isArray(parameters)) {
        const current = await readArm(armPath);
        if (current !== undefined && parameters.includes(current.keyDigest)) {
          arm = current;
        }
        const controls = await readOptionalJson(controlPath);
        if (Array.isArray(controls)) {
          contention = controls.find((candidate) => parameters.includes(candidate.keyDigest));
        }
      } else if ((arm !== undefined || contention?.kind === "COMMIT")
        && /^UPDATE\s+[^\s]*idempotency_record/iu.test(sql)
        && parameters?.includes("COMPLETED")) {
        completed = true;
      } else if (contention?.kind === "GUARDS") {
        const key = guardKey(sql, parameters, dialect);
        if (key !== undefined) acquisitions.push(key);
      }
      return result;
    };
    return runner;
  };
}

export function configureDataSource(dataSource) {
  configureInterruptionCheckpoints(
    dataSource,
    process.env.RESERBASE_EXAMPLE_INTERRUPTION_DIRECTORY,
  );
}

export function configureHost(host) {
  if (process.env.RESERBASE_EXAMPLE_SCENARIO_ID !== "CC-09") return;
  const directory = process.env.RESERBASE_EXAMPLE_INTERRUPTION_DIRECTORY;
  if (typeof directory !== "string" || !isAbsolute(directory)) {
    throw new Error("An absolute interruption directory is required");
  }
  const maintenance = host.server.jobExecution;
  if (maintenance === undefined) return;
  const commandPath = join(directory, "contention-maintenance-command.json");
  const claimedPath = join(directory, "contention-maintenance-claimed.json");
  const resultPath = join(directory, "contention-maintenance-result.json");
  let handling = false;
  const timer = setInterval(async () => {
    if (handling) return;
    handling = true;
    try {
      try {
        await rename(commandPath, claimedPath);
      } catch (error) {
        if (error.code === "ENOENT") return;
        throw error;
      }
      const { id } = JSON.parse(await readFile(claimedPath, "utf8"));
      if (typeof id !== "string" || !/^[a-f0-9-]{36}$/u.test(id)) {
        throw new Error("Invalid maintenance invocation identifier");
      }
      let result;
      try {
        result = await maintenance.runOnce({
          kind: "MAINTENANCE",
          jobId: "maintenance.expired-hold-cleanup",
          batchSize: 16,
          deadlineMilliseconds: 10_000,
        });
      } catch {
        result = null;
      }
      const pending = `${resultPath}.tmp`;
      await writeFile(pending, JSON.stringify({ id, pid: process.pid, result }), { mode: 0o600 });
      await rename(pending, resultPath);
      await unlink(claimedPath);
    } catch {
      clearInterval(timer);
      process.stderr.write("The isolated contention maintenance controller failed.\n");
    } finally {
      handling = false;
    }
  }, 30);
  timer.unref();
}
