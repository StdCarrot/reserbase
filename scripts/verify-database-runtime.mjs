import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, createReadStream } from "node:fs";
import { cp, lstat, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { executeVerificationCommand } from "./verification-process.mjs";

const minimumNode = "22.24.0";
const minimumAbi = "127";
const pnpmVersion = "11.29.1";
const memoryMiB = 1152;

const nativeProbe = `
const { createRequire } = require("node:module");
const fromTypeOrm = createRequire(process.cwd() + "/packages/typeorm/package.json");
const Sqlite = fromTypeOrm("better-sqlite3");
const db = new Sqlite(":memory:");
try {
  const { version } = db.prepare("SELECT sqlite_version() AS version").get();
  console.log("Runtime:", process.version, process.platform, process.arch,
    "ABI", process.versions.modules, "SQLite", version);
} finally {
  db.close();
}
`;

const verify = [
  "test \"$(pnpm --version)\" = " + pnpmVersion,
  "pnpm --version",
  "pnpm install --frozen-lockfile",
  "node -e '" + nativeProbe + "'",
  "pnpm verify",
];

function docker(arguments_, cwd) {
  return execFileSync("docker", arguments_, {
    cwd, encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function minimumRuntimeArguments(sourceDirectory, databaseNetwork, owner, packedArchives) {
  return [
    "run", "--init", "--name", owner, "--label", `reserbase.verification.runtime=${owner}`,
    "--memory", `${memoryMiB}m`, "--network", databaseNetwork,
    "--volume", `${sourceDirectory}:/source:ro`,
    "--env", "NEXT_TELEMETRY_DISABLED=1", "--env", "NO_COLOR=1",
    "--env", "RESERBASE_STAGE4_2_SOURCE_ROOT=/source",
    "--env", "RESERBASE_TEST_DIALECTS=postgres,mysql,sqlite",
    "--env", "RESERBASE_POSTGRES_HOST=postgres", "--env", "RESERBASE_POSTGRES_PORT=5432",
    "--env", "RESERBASE_MYSQL_HOST=mysql", "--env", "RESERBASE_MYSQL_PORT=3306",
    ...(packedArchives === undefined ? [] : ["--volume", `${packedArchives}:/release-archives:ro`]),
    `node:${minimumNode}-bookworm`, "sh", "-euc", [
      "test ! -e /workspace",
      "cp -a /source /workspace",
      "cd /workspace",
      'test "$(node --version)" = v' + minimumNode,
      `npm install --global pnpm@${pnpmVersion}`,
      ...verify,
      ...(packedArchives === undefined ? [] : ["node scripts/verify-package-contents.mjs --minimum-consumer /release-archives"]),
    ].join("\n"),
  ];
}

function assertFixture(container, databaseNetwork, alias, expectedMiB, root) {
  const value = JSON.parse(docker(["inspect", container], root))[0];
  if (value?.State.Running !== true || value.State.OOMKilled
    || value.NetworkSettings.Networks[databaseNetwork]?.Aliases?.includes(alias) !== true
    || value.HostConfig.Memory !== expectedMiB * 1024 ** 2) {
    throw new Error("Runtime verification requires healthy, bounded database fixtures on the release network");
  }
}

async function assertSourceOnly(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if ([".git", "node_modules", "dist", ".next", ".open-next"].includes(entry.name)
      || entry.isSymbolicLink()) {
      throw new Error(`Runtime snapshot contains a generated or non-source path: ${entry.name}`);
    }
    if (entry.isDirectory()) await assertSourceOnly(join(directory, entry.name));
  }
}

function ownedRuntime(owner, root) {
  return docker([
    "container", "ls", "-aq", "--filter", `label=reserbase.verification.runtime=${owner}`,
  ], root);
}

export async function readRuntimeEvidence(log, runtime) {
  const expectedVersion = runtime === "minimum" ? `v${minimumNode}` : process.version;
  const expectedPlatform = runtime === "minimum" ? "linux" : process.platform;
  const expectedAbi = runtime === "minimum" ? minimumAbi : process.versions.modules;
  let version;
  let files;
  let tests;
  let packedConsumer;
  const lines = createInterface({ input: createReadStream(log), crlfDelay: Infinity });
  for await (const line of lines) {
    const header = /^Runtime: ((v\d+\.\d+\.\d+) (\w+) (\w+) ABI (\d+) SQLite \d+\.\d+\.\d+)$/u.exec(line);
    if (header !== null) {
      const [, metadata, nodeVersion, platform, arch, abi] = header;
      version = nodeVersion === expectedVersion && platform === expectedPlatform
        && (runtime === "minimum" || arch === process.arch) && abi === expectedAbi
        ? metadata
        : undefined;
    }
    files = /^\s*Test Files\s+(.+)$/u.exec(line)?.[1]?.trim() ?? files;
    tests = /^\s*Tests\s+(.+)$/u.exec(line)?.[1]?.trim() ?? tests;
    const packed = /^Packed consumer at minimum runtime: (\{.*\})$/u.exec(line);
    if (packed !== null) {
      if (packedConsumer !== undefined) throw new Error("Duplicate minimum packed consumer receipt");
      packedConsumer = JSON.parse(packed[1]);
    }
  }
  return { version, files, tests, ...(packedConsumer === undefined ? {} : { packedConsumer }) };
}

export function successfulRuntimeReceipt({ exitCode, version, files, tests }) {
  return exitCode === 0 && Boolean(version && files && tests);
}

export async function runRuntimeVerification({
  root, sourceDirectory, source, environment, databaseNetwork, postgresContainer, mysqlContainer, packedArchives,
  observe, signal,
}) {
  if (![databaseNetwork, postgresContainer, mysqlContainer, sourceDirectory].every(Boolean)) {
    throw new Error("Runtime verification requires a frozen source snapshot and both database fixtures");
  }
  if (!/^[a-f0-9]{40}$/u.test(source?.commit) || !/^[a-f0-9]{64}$/u.test(source?.digest)) {
    throw new Error("Runtime verification requires the source commit and snapshot digest");
  }
  if (!isAbsolute(sourceDirectory) || resolve(sourceDirectory) === resolve(root)
    || !(await lstat(sourceDirectory)).isDirectory()) {
    throw new Error("Runtime verification requires a separate source snapshot");
  }
  await assertSourceOnly(sourceDirectory);
  function assertFixtures() {
    assertFixture(postgresContainer, databaseNetwork, "postgres", 384, root);
    assertFixture(mysqlContainer, databaseNetwork, "mysql", 512, root);
  }
  assertFixtures();
  const evidenceDirectory = await mkdtemp(join(tmpdir(), "reserbase-runtime-evidence-"));
  const current = join(evidenceDirectory, "current-source");
  const owner = `reserbase-runtime-${randomUUID()}`;

  async function run(runtime, command, arguments_, cwd) {
    const log = join(evidenceDirectory, `${runtime}.log`);
    appendFileSync(log, "", { flag: "wx", mode: 0o600 });
    const capture = (chunk) => {
      appendFileSync(log, chunk);
      process.stdout.write(chunk);
    };
    await observe({ runtime, source, log, state: "starting" });
    const result = await executeVerificationCommand({
      command, arguments: arguments_, cwd, abortSignal: signal,
      environment: {
        ...environment, NEXT_TELEMETRY_DISABLED: "1", NO_COLOR: "1",
        RESERBASE_TEST_DIALECTS: "postgres,mysql,sqlite",
        RESERBASE_STAGE4_2_SOURCE_ROOT: runtime === "current" ? sourceDirectory : undefined,
      },
      onStdout: capture, onStderr: capture,
    });
    const receipt = {
      runtime, source, log, state: "finished", exitCode: result.exitCode,
      signal: result.signal, cleanupDiagnostics: result.cleanupDiagnostics,
      ...await readRuntimeEvidence(log, runtime),
    };
    await observe(receipt);
    return receipt;
  }

  const failures = [];
  const runtimes = [];
  function recordResult(receipt) {
    runtimes.push(receipt);
    if (!successfulRuntimeReceipt(receipt)) {
      failures.push(new Error(`${receipt.runtime} pnpm verify failed or did not report valid runtime metadata and test totals`));
    }
  }
  try {
    await cp(sourceDirectory, current, { recursive: true });
    recordResult(await run("current", "sh", ["-euc", verify.join("\n")], current));
  } finally {
    await rm(current, { recursive: true, force: true });
  }

  signal?.throwIfAborted();
  try {
    recordResult(await run("minimum", "docker", minimumRuntimeArguments(
      sourceDirectory, databaseNetwork, owner, packedArchives,
    ), root));
  } finally {
    const id = ownedRuntime(owner, root);
    if (id !== "") {
      try {
        const value = JSON.parse(docker(["inspect", id], root))[0];
        await observe({
          runtime: "minimum", state: "container", id, image: value.Image,
          memory: value.HostConfig.Memory, oomKilled: value.State.OOMKilled,
          exitCode: value.State.ExitCode,
        });
        if (value.State.OOMKilled) failures.push(new Error("Minimum runtime was OOM-killed"));
      } finally {
        docker(["rm", "-f", id], root);
      }
    }
    if (ownedRuntime(owner, root) !== "") throw new Error("Minimum runtime container cleanup incomplete");
    await observe({ runtime: "minimum", state: "removed", owner });
  }
  assertFixtures();
  if (failures.length > 0) {
    throw new AggregateError(failures, `Runtime verification failed. Logs: ${evidenceDirectory}`);
  }
  return { runtimes };
}
