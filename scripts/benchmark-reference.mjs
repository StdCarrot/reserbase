#!/usr/bin/env node
import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { arch, cpus, platform, release, tmpdir, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { archiveSource } from "./verify-representative-scenarios.mjs";

const root = resolve(import.meta.dirname, "..");
const benchmarks = "benchmarks/reference";
const signal = new AbortController();
for (const event of ["SIGINT", "SIGTERM"]) {
  process.on(event, () => signal.abort(new Error(event)));
}

function docker(...args) {
  return execFileSync("docker", args, {
    encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function inspect(container) {
  return JSON.parse(docker("inspect", container))[0];
}

async function run(command, args, { cwd, env = process.env, log }) {
  signal.signal.throwIfAborted();
  const stream = createWriteStream(log, { flags: "wx", mode: 0o600 });
  try {
    await new Promise((yes, no) => {
      const child = spawn(command, args, { cwd, env, signal: signal.signal, stdio: ["ignore", "pipe", "pipe"] });
      child.stdout.pipe(stream, { end: false });
      child.stderr.pipe(stream, { end: false });
      let failure;
      child.on("error", (error) => { failure = error; });
      child.once("close", (code) => code === 0 && !failure ? yes()
        : no(new Error(`${command} exited ${code ?? "without a code"}. Log: ${log}`, { cause: failure })));
      stream.once("error", no);
    });
  } finally {
    await new Promise((yes) => stream.end(yes));
  }
}

async function eventually(check, message) {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    signal.signal.throwIfAborted();
    try {
      if (await check()) return;
    } catch { /* Readiness waits for the owned services to start. */ }
    await delay(500, undefined, { signal: signal.signal });
  }
  throw new Error(message);
}

async function availablePort() {
  const listener = createServer();
  try {
    await new Promise((yes, no) => {
      listener.once("error", no);
      listener.listen(0, "127.0.0.1", yes);
    });
    return listener.address().port;
  } finally {
    await new Promise((yes) => listener.close(yes));
  }
}

function mappedPort(container, port) {
  const match = /^127\.0\.0\.1:(\d+)$/u.exec(docker("port", container, String(port)));
  if (match === null) throw new Error("Benchmark database must bind a loopback port");
  return Number(match[1]);
}

async function assertClosed(port) {
  await new Promise((yes, no) => {
    const connection = createConnection({ host: "127.0.0.1", port });
    connection.setTimeout(1_000, () => {
      connection.destroy();
      no(new Error(`Benchmark port ${port} did not settle`));
    });
    connection.once("connect", () => {
      connection.destroy();
      no(new Error(`Benchmark port ${port} remains occupied`));
    });
    connection.once("error", (error) => error.code === "ECONNREFUSED" ? yes() : no(error));
  });
}

function databaseQuery(config, container, sql) {
  const args = config.engine === "postgres"
    ? ["sh", "-eu", "-c", 'export PGPASSWORD="$POSTGRES_PASSWORD"; exec psql -h 127.0.0.1 -U benchmark -At -v ON_ERROR_STOP=1 "$@"', "psql", "-d", config.database, "-c", sql]
    : ["sh", "-eu", "-c", 'export MYSQL_PWD="$MYSQL_PASSWORD"; exec mysql -h 127.0.0.1 -u benchmark -N -B "$@"', "mysql", config.database, "-e", sql];
  return docker("exec", container, ...args);
}

const postgresSettings = "SELECT name, setting || COALESCE(unit, '') FROM pg_settings WHERE name IN ('max_connections','shared_buffers','work_mem','fsync','synchronous_commit','effective_cache_size') ORDER BY name";
const mysqlSettings = "SHOW VARIABLES WHERE Variable_name IN ('max_connections','innodb_buffer_pool_size','innodb_flush_log_at_trx_commit','sync_binlog','performance_schema')";

function resourceProof(container) {
  const state = inspect(container);
  const data = docker("exec", container, "sh", "-ec",
    "cat /sys/fs/cgroup/cpu.max /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory.peak /sys/fs/cgroup/memory.events");
  const [quota, period, memory, peak, ...events] = data.split(/\s+/u);
  const counters = Object.fromEntries(Array.from({ length: events.length / 2 }, (_, index) => [
    events[index * 2], Number(events[index * 2 + 1]),
  ]));
  const limitedCpus = Number(quota) / Number(period);
  if (limitedCpus !== state.HostConfig.NanoCpus / 1e9 || Number(memory) !== state.HostConfig.Memory
    || !Number.isSafeInteger(Number(peak)) || !Number.isSafeInteger(counters.oom)
    || !Number.isSafeInteger(counters.oom_kill)) throw new Error("Container cgroup limits could not be established");
  return {
    id: state.Id,
    image: state.Image,
    cpus: limitedCpus,
    memoryBytes: Number(memory),
    peakMemoryBytes: Number(peak),
    oomKilled: state.State.OOMKilled || counters.oom_kill > 0,
    oomEvents: counters.oom,
    memoryEvents: counters,
  };
}

function fixture(kind, owner) {
  return docker(kind, "ls", "-q", ...(kind === "container" ? ["-a"] : []),
    "--filter", `label=reserbase.benchmark.owner=${owner}`);
}

function cleanupFixtures(owner) {
  for (const [kind, method] of [["container", ["rm", "-f"]], ["network", ["rm"]], ["volume", ["rm"]]]) {
    const resources = fixture(kind, owner).split("\n").filter(Boolean);
    if (resources.length > 0) docker(kind, ...method, ...resources);
  }
  const containersRemoved = fixture("container", owner) === "";
  return {
    appRemoved: containersRemoved, databaseRemoved: containersRemoved,
    networkRemoved: fixture("network", owner) === "", volumesRemoved: fixture("volume", owner) === "",
  };
}

async function benchmark(engine, context) {
  const { source, workspace, output, image, hostInfo, anchorDate } = context;
  const configPath = join(workspace, benchmarks, `${engine}.config.json`);
  const config = JSON.parse(await readFile(configPath));
  const owner = `reserbase-bench-${engine}-${randomBytes(6).toString("hex")}`;
  const label = ["--label", `reserbase.benchmark.owner=${owner}`];
  const db = `${owner}-db`;
  const app = `${owner}-app`;
  const volume = `${owner}-data`;
  const password = randomBytes(24).toString("hex");
  const key = randomBytes(32).toString("base64url");
  const appPort = await availablePort();
  const origin = `http://127.0.0.1:${appPort}`;
  const probeToken = randomBytes(32).toString("base64url");
  const variables = {
    TZ: "UTC",
    RESERBASE_DATABASE_DIALECT: engine,
    RESERBASE_DATABASE_NAMESPACE: config.namespace,
    RESERBASE_DATABASE_NAMESPACE_STRATEGY: config.namespaceStrategy,
    RESERBASE_CREDENTIAL_PROTECTION_KEY: key,
    RESERBASE_PUBLIC_ORIGIN: origin,
  };
  const url = (host, port) => `${engine}://benchmark:${password}@${host}:${port}/${config.database}`;
  const secrets = join(workspace, `${owner}.env`);
  const databaseEnv = engine === "postgres"
    ? { POSTGRES_USER: "benchmark", POSTGRES_PASSWORD: password, POSTGRES_DB: config.database }
    : { MYSQL_USER: "benchmark", MYSQL_PASSWORD: password, MYSQL_DATABASE: config.database,
        MYSQL_ROOT_PASSWORD: randomBytes(24).toString("hex") };
  const writeEnv = (values) => writeFile(secrets,
    Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join(""), { mode: 0o600 });
  let raw;
  let cleanup;
  let dbPort;
  const startedAt = new Date().toISOString();
  try {
    docker("network", "create", ...label, owner);
    docker("volume", "create", ...label, volume);
    await writeEnv({ ...databaseEnv, TZ: "UTC" });
    docker("run", "-d", "--name", db, "--network", owner, "--network-alias", "database",
      ...label, "--cpus", String(config.databaseCpus), "--memory", String(config.memoryBytes),
      "--memory-swap", String(config.memoryBytes), "--env-file", secrets,
      "--publish", `127.0.0.1::${config.port}`,
      "--mount", `type=volume,source=${volume},target=${engine === "postgres" ? "/var/lib/postgresql" : "/var/lib/mysql"}`,
      config.image, ...(engine === "mysql" ? ["--innodb-buffer-pool-size=128M", "--max-connections=100"] : []));
    await eventually(() => databaseQuery(config, db, "SELECT 1") === "1", "Owned SQL fixture did not become ready");
    dbPort = mappedPort(db, config.port);
    const datasetFile = join(workspace, `${engine}-dataset.json`);
    const measuredFile = join(output, `${engine}-measured.json`);
    const env = {
      ...process.env, ...variables, RESERBASE_DATABASE_URL: url("127.0.0.1", dbPort),
      RESERBASE_BENCHMARK_DATASET: datasetFile, RESERBASE_BENCHMARK_WORKLOAD: measuredFile,
      RESERBASE_BENCHMARK_ANCHOR_DATE: anchorDate,
    };
    const execute = (script, ...args) => run(process.execPath, ["--experimental-strip-types", join(benchmarks, script), ...args],
      { cwd: workspace, env, log: join(output, `${engine}-${script}.log`) });
    await execute("dataset.ts", "seed", configPath);
    await writeEnv({
      ...variables,
      RESERBASE_DATABASE_URL: url("database", config.port),
      RESERBASE_OPERATIONAL_PROBE_TOKEN: probeToken,
      RESERBASE_EXAMPLE_ACCEPTANCE: "1",
      RESERBASE_EXAMPLE_FIXTURE_MODULE: "/workspace/benchmarks/reference/admission-fixture.mjs",
    });
    docker("run", "-d", "--name", app, "--network", owner, ...label,
      "--cpus", String(config.appCpus), "--memory", String(config.memoryBytes), "--memory-swap", String(config.memoryBytes),
      "--env-file", secrets, "--publish", `127.0.0.1:${appPort}:3000`, image);
    await eventually(async () => {
      const response = await fetch(`${origin}/api/reserbase/health/ready`, {
        headers: { authorization: `Bearer ${probeToken}` },
        signal: AbortSignal.timeout(1_000),
      });
      await response.body?.cancel();
      return response.ok;
    }, "Museum production readiness did not pass");
    await execute("workload.ts", configPath);
    const workload = JSON.parse(await readFile(measuredFile, "utf8"));
    const meta = JSON.parse(docker("exec", app, "node", "-p",
      "JSON.stringify({node:process.version,abi:process.versions.modules,next:require('next/package.json').version,production:process.env.NODE_ENV==='production'})"));
    const appCommands = docker("top", app, "-eo", "pid,comm").split("\n").slice(1);
    const version = databaseQuery(config, db, "SELECT VERSION()");
    const settings = Object.fromEntries(databaseQuery(config, db, engine === "postgres" ? postgresSettings : mysqlSettings)
      .split("\n").map((line) => line.split(engine === "postgres" ? "|" : "\t")));
    const poolSessions = Number(databaseQuery(config, db, engine === "postgres"
      ? "SELECT COUNT(*) FROM pg_stat_activity WHERE usename = current_user AND datname = current_database() AND pid <> pg_backend_pid()"
      : "SELECT COUNT(*) FROM information_schema.processlist WHERE USER = 'benchmark' AND ID <> CONNECTION_ID()"));
    const warmupVerified = poolSessions > 0 && poolSessions <= config.poolSize
      && ["room", "museum"].every((variant) => workload.samples.some((sample) =>
        sample.phase === "warmup" && sample.routeVariant === variant && sample.status === 200));
    raw = {
      formatVersion: 1, engine,
      config: {
        warmupGroups: config.warmupSeconds / 2, measuredGroups: config.durationSeconds / 2,
        periodMs: 2_000, readsPerGroup: config.requestsPerSecond * config.readPercent / 50,
        writesPerGroup: config.contentionClients, writeOffsetMs: 900,
      },
      samples: workload.samples, groups: workload.groups,
      elapsedMs: workload.elapsedMs,
      environment: {
        source, host: hostInfo, startedAt, endedAt: new Date().toISOString(),
        app: { ...resourceProof(app), ...meta, processCount: appCommands.length, entrypoint: "@reserbase/example-museum" },
        database: { ...resourceProof(db), engine, version },
        dataset: workload.dataset, pool: { size: config.poolSize, warmupVerified, observedSessions: poolSessions }, settings,
      },
    };
  } finally {
    if (raw === undefined) {
      for (const [kind, name] of [["app", app], ["database", db]]) {
        try {
          const { Id, State } = inspect(name);
          await writeFile(join(output, `${engine}-${kind}-state.json`), JSON.stringify({
            id: Id, running: State.Running, oomKilled: State.OOMKilled, exitCode: State.ExitCode,
          }) + "\n", { mode: 0o600 });
        } catch { /* Cleanup does not depend on failure evidence. */ }
      }
      try {
        const logs = docker("logs", "--tail", "15", app);
        await writeFile(join(output, `${engine}-app-error.log`), logs.replaceAll(password, "[redacted]").replaceAll(key, "[redacted]"), { mode: 0o600 });
      } catch { /* The application may not have started. */ }
    }
    cleanup = cleanupFixtures(owner);
    await rm(secrets, { force: true });
  }
  if (!Object.values(cleanup).every(Boolean)) throw new Error("Benchmark resources remain");
  await Promise.all([appPort, dbPort].map(assertClosed));
  cleanup.closedPorts = [appPort, dbPort];
  raw.environment.cleanup = cleanup;
  const rawFile = join(output, `${engine}-raw.json`);
  await writeFile(rawFile, JSON.stringify(raw, null, 2) + "\n", { mode: 0o600 });
  console.log(`${engine} evidence: ${rawFile}`);
  await run(process.execPath, ["--experimental-strip-types", join(benchmarks, "report.ts"),
    "record", rawFile, join(output, `${engine}-result.json`)], {
    cwd: workspace, log: join(output, `${engine}-validation.log`),
  });
}

async function main() {
  const [out, ...requested] = process.argv.slice(2);
  if (!out || requested.some((engine) => !["postgres", "mysql"].includes(engine))
    || new Set(requested).size !== requested.length) {
    throw new Error("Usage: pnpm benchmark:reference /absolute/evidence-directory [postgres mysql]");
  }
  const output = resolve(out);
  await mkdir(output, { mode: 0o700 });
  const scratch = await mkdtemp(join(tmpdir(), "reserbase-benchmark-"));
  const snapshot = join(scratch, "source");
  const image = `reserbase-benchmark:${randomBytes(6).toString("hex")}`;
  try {
    const source = await archiveSource(snapshot);
    const anchorDate = new Date().toISOString().slice(0, 10);
    const hostInfo = {
      platform: platform(), version: release(), arch: arch(), cpu: cpus()[0]?.model,
      cpuCount: cpus().length, memoryBytes: totalmem(),
      docker: JSON.parse(docker("info", "--format", "{{json .}}"), (key, value) =>
        key === "" ? { cpus: value.NCPU, memoryBytes: value.MemTotal, cgroupVersion: value.CgroupVersion,
          version: value.ServerVersion, os: value.OperatingSystem, architecture: value.Architecture } : value),
    };
    await run("docker", ["build", "--file", join(snapshot, benchmarks, "Dockerfile"), "--tag", image, snapshot],
      { cwd: scratch, log: join(output, "docker-build.log") });
    const workspace = snapshot;
    await run("pnpm", ["install", "--frozen-lockfile"], { cwd: workspace, log: join(output, "install.log") });
    await run("pnpm", ["--filter", "@reserbase/reference-benchmark^...", "build"], { cwd: workspace, log: join(output, "build.log") });
    for (const engine of requested.length === 0 ? ["postgres", "mysql"] : requested) {
      await benchmark(engine, { source, workspace, output, image, hostInfo, anchorDate });
    }
  } finally {
    try {
      if (docker("image", "ls", "-q", "--filter", `reference=${image}`) !== "") docker("image", "rm", image);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
