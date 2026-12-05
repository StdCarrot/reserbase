#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { access, appendFile, lstat, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { setTimeout } from "node:timers/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = resolve(import.meta.dirname, "..");
const composeFile = join(root, "compose.compatibility.yaml");
const browserExecutable = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const runEnvironment = { ...process.env, NEXT_TELEMETRY_DISABLED: "1" };

function output(command, args, env = runEnvironment) {
  return execFileSync(command, args, {
    cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15_000,
  }).trim();
}

export function command(command, args, env = runEnvironment) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, env, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} ${args.join(" ")} exited ${code ?? signal}`));
    });
  });
}

export async function archiveSource(snapshot, { checkPath = () => {}, trackedOnly = false } = {}) {
  const gitEnvironment = { PATH: process.env.PATH };
  const commit = output("git", ["rev-parse", "HEAD"], gitEnvironment);
  const flags = trackedOnly ? [] : ["--others", "--exclude-standard"];
  const paths = [...new Set(output("git", ["ls-files", "-z", "--cached", ...flags], gitEnvironment)
    .split("\0").filter(Boolean))].sort();
  const hash = createHash("sha256").update(commit + "\0");
  const physicalRoot = snapshot === undefined ? undefined : await realpath(root);
  for (const path of paths) {
    checkPath(path);
    hash.update(path + "\0");
    const sourcePath = join(root, path);
    const info = await lstat(sourcePath).catch((error) => {
      if (error?.code !== "ENOENT") throw error;
    });
    if (info !== undefined && !info.isFile()) throw new Error(`Unsupported release source entry ${path}`);
    if (info !== undefined && physicalRoot !== undefined && await realpath(sourcePath) !== join(physicalRoot, path)) {
      throw new Error(`Unsupported release source path ${path}`);
    }
    const content = await readFile(sourcePath).catch((error) => {
      if (error?.code === "ENOENT") return undefined;
      throw error;
    });
    hash.update(content === undefined ? "missing\0" : createHash("sha256").update(content).digest("hex") + "\0");
    if (snapshot !== undefined && content !== undefined && info !== undefined) {
      const destination = join(snapshot, path);
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, content, { mode: info.mode & 0o777, flag: "wx" });
    }
  }
  return { commit, digest: hash.digest("hex") };
}

function portFromCompose(value) {
  const match = /^127\.0\.0\.1:(\d{1,5})$/u.exec(value);
  if (match === null || Number(match[1]) > 65_535 || Number(match[1]) < 1) {
    throw new Error("Compatibility database did not publish a loopback port");
  }
  return Number(match[1]);
}

export async function assertClosed(port) {
  await new Promise((resolve, reject) => {
    const connection = createConnection({ host: "127.0.0.1", port });
    connection.setTimeout(2_000, () => { connection.destroy(); reject(new Error(`Listener ${port} did not settle`)); });
    connection.once("connect", () => { connection.destroy(); reject(new Error(`Listener ${port} remains occupied`)); });
    connection.once("error", (error) => error.code === "ECONNREFUSED" ? resolve() : reject(error));
  });
}

async function waitForDatabase(compose, service, env, signal) {
  // Probe TCP, because first-start PostgreSQL/MySQL may temporarily accept
  // socket-only connections while provisioning an empty volume.
  const ping = service === "postgres"
    ? ["pg_isready", "-h", "127.0.0.1", "-t", "2", "-U", "postgres", "-d", "postgres"]
    : ["mysqladmin", "ping", "--protocol=tcp", "-h", "127.0.0.1", "--connect-timeout=2", "--silent"];
  const deadline = Date.now() + 150_000;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    try {
      output("docker", [...compose, "exec", "-T", service, ...ping], env);
      return;
    } catch {
      await setTimeout(1_500, undefined, { signal });
    }
  }
  throw new Error(`Compatibility ${service} did not become ready on TCP`);
}

export async function withDatabases(targets, observe, run, options = {}) {
  const services = targets.filter((target) => target !== "sqlite");
  if (services.length === 0) return run({ environment: { ...runEnvironment } });
  const project = options.project ?? `reserbase-release-${randomBytes(8).toString("hex")}`;
  if (!/^reserbase-release-[0-9a-f]{16}$/u.test(project)) throw new Error("Invalid release fixture project");
  const compose = ["compose", "--file", composeFile, "--project-name", project];
  const env = {
    ...runEnvironment,
    RESERBASE_POSTGRES_PORT: "0",
    RESERBASE_MYSQL_PORT: "0",
    RESERBASE_POSTGRES_MEMORY_LIMIT: "384m",
    RESERBASE_MYSQL_MEMORY_LIMIT: "512m",
  };
  const resourcePorts = [];
  const containers = {};
  let failure;
  let result;
  const resourceKinds = ["container", "volume", "network"];
  const resources = (kind) => output("docker", [kind, "ls", ...(kind === "container" ? ["-a"] : []),
    "-q", "--filter", `label=com.docker.compose.project=${project}`], env);
  if (options.project !== undefined && resourceKinds.some((kind) => resources(kind) !== "")) {
    throw new Error("Compatibility project already exists");
  }
  await observe({ project, services, state: "starting" });
  try {
    options.signal?.throwIfAborted();
    await command("docker", [...compose, "up", "--detach", ...services], env);
    for (const service of services) {
      const port = portFromCompose(output("docker", [...compose, "port", service, service === "postgres" ? "5432" : "3306"], env));
      const name = service === "postgres" ? "RESERBASE_POSTGRES_PORT" : "RESERBASE_MYSQL_PORT";
      process.env[name] = String(port);
      runEnvironment[name] = String(port);
      const prefix = service === "postgres" ? "RESERBASE_POSTGRES" : "RESERBASE_MYSQL";
      for (const [key, value] of Object.entries({
        HOST: "127.0.0.1", USER: service === "postgres" ? "postgres" : "root",
        ADMIN_DATABASE: service === "postgres" ? "postgres" : "mysql",
      })) {
        process.env[`${prefix}_${key}`] = value;
        runEnvironment[`${prefix}_${key}`] = value;
      }
      delete process.env[`${prefix}_PASSWORD`];
      delete runEnvironment[`${prefix}_PASSWORD`];
      resourcePorts.push(port);
      await waitForDatabase(compose, service, env, options.signal);
      containers[service] = output("docker", [...compose, "ps", "--quiet", service], env);
      const version = output("docker", [...compose, "exec", "-T", service, service === "postgres" ? "postgres" : "mysqld", "--version"], env);
      await observe({ project, service, port, version, state: "ready" });
    }
    result = await run({
      environment: { ...runEnvironment },
      databaseNetwork: `${project}_default`,
      postgresContainer: containers.postgres,
      mysqlContainer: containers.mysql,
    });
  } catch (error) {
    failure = error;
  }

  const cleanupFailures = [];
  try {
    const ids = output("docker", [...compose, "ps", "-a", "-q"], env).split("\n").filter(Boolean);
    for (const id of ids) {
      const state = output("docker", ["inspect", "--format", "{{.State.OOMKilled}} {{.HostConfig.Memory}}", id], env);
      await observe({ project, id, state });
      if (state.startsWith("true ")) cleanupFailures.push(new Error("Compatibility container was OOM-killed"));
    }
  } catch (error) {
    cleanupFailures.push(error);
  }
  try {
    await command("docker", [...compose, "down", "--volumes", "--remove-orphans"], env);
    for (const kind of resourceKinds) {
      if (resources(kind) !== "") throw new Error(`Compatibility ${kind} cleanup incomplete`);
    }
    await Promise.all(resourcePorts.map(assertClosed));
    await observe({ project, state: "removed", closedPorts: resourcePorts });
  } catch (error) {
    cleanupFailures.push(error);
  }
  if (cleanupFailures.length > 0) {
    throw new AggregateError(failure === undefined ? cleanupFailures : [failure, ...cleanupFailures], "Compatibility database cleanup failed");
  }
  if (failure !== undefined) throw failure;
  return result;
}

async function main() {
  const { createServer } = await import("vite");
  const { values } = parseArgs({
    options: {
      implementation: { type: "string" },
      target: { type: "string" },
      surface: { type: "string" },
      id: { type: "string" },
      "namespace-strategy": { type: "string" },
      output: { type: "string" },
      plan: { type: "boolean" },
      "skip-build": { type: "boolean" },
      "continue-on-assertion-failure": { type: "boolean" },
    },
  });
  const loader = await createServer({ root, configFile: false, server: { middlewareMode: true, watch: null, hmr: false, ws: false }, logLevel: "error" });
  try {
    const manifest = await loader.ssrLoadModule("/packages/testing/src/release/scenario-manifest.ts");
    const keys = ["implementation", "target", "surface", "id"];
    const focused = keys.some((key) => values[key] !== undefined) || values["namespace-strategy"] !== undefined;
    if (values["namespace-strategy"] !== undefined && !["schema", "prefix", "database"].includes(values["namespace-strategy"])) {
      throw new Error("Unsupported release namespace strategy");
    }
    if (values["skip-build"] && !focused) throw new Error("A complete release run must build its source");
    const matches = (row) => keys.every((key) => values[key] === undefined || values[key] === row[key])
      && (values["namespace-strategy"] === undefined
        || values["namespace-strategy"] === (row.namespaceStrategy ?? (row.target === "postgres" ? "schema" : "prefix")));
    const selected = manifest.REQUIRED_RELEASE_SCENARIOS.filter(matches);
    const deferred = manifest.RELEASE_SCENARIO_DEFERRALS.filter(matches);
    if (selected.length === 0 && deferred.length === 0) {
      throw new Error("No release scenarios match the supplied selection");
    }
    if (values.plan) {
      process.stdout.write(JSON.stringify({ required: selected, deferred }, null, 2) + "\n");
      return;
    }
    if (selected.length === 0) {
      throw new Error("The selected performance scenarios are deferred to the benchmark gate");
    }
    const evidence = values.output ?? join(await mkdtemp(join(tmpdir(), "reserbase-release-evidence-")), "scenarios.jsonl");
    const source = await archiveSource();
    const implementations = [...new Set(selected.map(({ implementation }) => implementation))];
    await writeFile(evidence, "", { flag: "wx", mode: 0o600 });
    const write = (record) => appendFile(evidence, JSON.stringify(record) + "\n");
    await write({ type: "manifest", ...source, scope: focused ? "focused" : "full", runtime: process.version,
      abi: process.versions.modules, platform: process.platform, architecture: process.arch,
      pnpm: output("pnpm", ["--version"]),
      continueOnAssertionFailure: values["continue-on-assertion-failure"] ?? false,
      expected: selected.map(manifest.releaseScenarioKey), deferred: manifest.RELEASE_SCENARIO_DEFERRALS });
    process.stdout.write(`Release evidence: ${evidence}\n`);

    if (!values["skip-build"]) {
      const selectors = implementations.flatMap((implementation) => [
        "--filter", `@reserbase/example-${implementation}^...`,
      ]);
      await command("pnpm", [
        "--filter", "@reserbase/testing", ...selectors, "--workspace-concurrency=1", "--if-present", "run", "build",
      ]);
      for (const implementation of implementations) {
        await command("pnpm", ["--dir", `examples/${implementation}`, "exec", "next", "build"]);
      }
    }
    if (selected.some(({ surface }) => surface === "browser")) {
      if (runEnvironment.AGENT_BROWSER_EXECUTABLE_PATH === undefined && process.platform === "darwin") {
        await access(browserExecutable);
        runEnvironment.AGENT_BROWSER_EXECUTABLE_PATH = browserExecutable;
      }
      const browserCli = output("agent-browser", ["--version"]);
      const executable = runEnvironment.AGENT_BROWSER_EXECUTABLE_PATH;
      const browser = executable === undefined ? undefined : output(executable, ["--version"]);
      await write({ type: "browser", cli: browserCli, installed: browser });
    }
    const sqliteCase = selected.find(({ target }) => target === "sqlite");
    if (sqliteCase !== undefined) {
      const version = output(process.execPath, [
        "--input-type=module", "--eval",
        `import { createRequire } from "node:module";
const require = createRequire(process.argv[1]);
const SQLite = require("better-sqlite3");
const database = new SQLite(":memory:");
try { console.log(database.prepare("SELECT sqlite_version() AS version").get().version); }
finally { database.close(); }`,
        join(root, "examples", sqliteCase.implementation, "package.json"),
      ]);
      await write({ type: "resource", service: "sqlite", version });
    }
    const registry = new Map();
    for (const implementation of implementations) {
      const module = await loader.ssrLoadModule(`/examples/${implementation}/test/release-scenarios.ts`);
      const required = selected.filter((row) => row.implementation === implementation);
      registry.set(implementation, {
        module,
        cases: manifest.assertReleaseScenarioRegistry(implementation, module.releaseScenarios, required),
      });
    }
    const { runReleaseScenario, ReleaseScenarioAssertionFailure } = await loader.ssrLoadModule("/packages/testing/src/release/scenario-runner.ts");
    const executed = [];
    const failures = [];
    const lanes = new Map();
    for (const row of selected) {
      const lane = `${row.implementation}/${row.target}`;
      const counts = lanes.get(lane) ?? { required: 0, attempted: 0, passed: 0 };
      counts.required++;
      lanes.set(lane, counts);
    }
    await withDatabases([...new Set(selected.map(({ target }) => target))], (resource) => (
      write({ type: "resource", ...resource })
    ), async () => {
      for (const row of selected) {
        const key = manifest.releaseScenarioKey(row);
        const lane = `${row.implementation}/${row.target}`;
        const counts = lanes.get(lane);
        if (counts.attempted === 0) {
          await write({ type: "lane-started", lane, required: counts.required });
          process.stdout.write(`${lane} starting ${counts.required} scenarios\n`);
        }
        const { module, cases } = registry.get(row.implementation);
        const scenario = cases.get(manifest.releaseScenarioCaseKey(row));
        const startedAt = new Date().toISOString();
        await write({ type: "started", key, startedAt });
        try {
          const observation = await runReleaseScenario({
            row, scenario, module,
            packageDirectory: join(root, "examples", row.implementation),
            interruptionModule: join(root, "examples/shared/test/interruption-checkpoint.mjs"),
            environment: runEnvironment,
          });
          await write({ type: "passed", startedAt, completedAt: new Date().toISOString(), ...observation });
          executed.push(observation.key);
          counts.passed++;
          process.stdout.write(`[${executed.length}/${selected.length}] ${key} passed\n`);
        } catch (error) {
          const assertion = error instanceof ReleaseScenarioAssertionFailure;
          await write({ type: "failed", key, startedAt, completedAt: new Date().toISOString(), assertion });
          if (!values["continue-on-assertion-failure"] || !assertion) {
            throw new Error(`Release scenario failed: ${key}`, { cause: error });
          }
          failures.push(key);
          process.stderr.write(`Release scenario assertion failed: ${key}\n`);
          if (runEnvironment.RESERBASE_RELEASE_DEBUG === "1") console.error(error.cause);
        }
        counts.attempted++;
        if (counts.attempted === counts.required) {
          const type = counts.passed === counts.required ? "lane-complete" : "lane-incomplete";
          await write({ type, lane, executed: counts.passed });
        }
      }
    });
    if (failures.length > 0) {
      throw new Error(`Release scenario assertions failed in ${failures.length} of ${selected.length} cases`);
    }
    manifest.assertReleaseScenarioExecutions(selected, executed);
    const current = await archiveSource();
    if (source.digest !== current.digest || source.commit !== current.commit) {
      throw new Error("Release source changed during verification");
    }
    await write({ type: "complete", ...source, executed: executed.length, fullMatrix: !focused });
  } finally {
    await loader.close();
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    // Evidence excludes potentially credential-bearing errors from test adapters.
    process.stderr.write(`${error instanceof Error ? error.message : "Release verification failed"}\n`);
    if (process.env.RESERBASE_RELEASE_DEBUG === "1") console.error(error);
    process.exitCode = 1;
  });
}
