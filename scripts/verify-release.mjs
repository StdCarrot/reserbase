#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, createReadStream } from "node:fs";
import { access, appendFile, lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { archiveSource, assertClosed, withDatabases } from "./verify-representative-scenarios.mjs";
import { executeVerificationCommand } from "./verification-process.mjs";
import { lambdaArtifactProof, lambdaEnvironment, privateOutputDirectory } from "./build-reference-lambda.mjs";

const root = resolve(import.meta.dirname, "..");
const runtime = process.execPath;
const expectedCoverage = [
  "0", "1", "2", "2.1", "3", "4", "4.1", "4.2", "5", "5.1", "5.2", "6",
];
const requiredProofs = [
  "public-contents", "package-contents", "runtime-verification", "database-verification",
  "sdk-contract", "example-integration", "example-browser", "lambda-artifact", "lambda-invocation",
  "reference-auth-browser", "interaction-browser", "caldav-fixtures", "caldav-client-profiles",
  "delivery-browser", "delivery-postgres", "delivery-mysql", "reference-benchmarks",
];
const targets = ["postgres-schema", "mysql-database", "mysql-prefix", "sqlite-prefix"];
const databaseResults = [137, 9, 127, 127];
const packageNames = ["admin", "auth", "caldav", "cli", "core", "next", "notifications",
  "payments", "sdk", "server", "testing", "typeorm"];
const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const privatePaths = ["ai-docs", "AGENTS.md", ".agents", ".codex", ".aws", "CLAUDE.md"];
const publicDocuments = [
  "README.md", "INSTALLATION.md", "OPERATIONS.md", "MIGRATIONS.md", "RECOVERY.md", "RELEASING.md", "BENCHMARKS.md",
];

const pnpm = (args) => ["pnpm", args];
const node = (args) => [runtime, args];

export function releaseSteps(output) {
  return [
    { id: "public-contents", stages: ["6"] },
    { id: "package-contents", stages: ["6"], invocation: node(["scripts/verify-package-contents.mjs"]) },
    { id: "runtime-verification", stages: ["0", "1", "2", "2.1", "3", "4", "4.1", "4.2", "5", "5.1", "5.2", "6"],
      invocation: node(["scripts/verify-database-release.mjs", "--phase", "runtime", "--output", join(output, "runtime.jsonl")]) },
    { id: "database-verification", stages: ["0", "1", "2", "2.1", "3", "4", "4.1", "4.2", "5", "5.1", "5.2", "6"],
      invocation: node(["scripts/verify-database-release.mjs", "--phase", "migration", "--phase", "functional", "--phase", "contention",
        "--output", join(output, "database.jsonl")]) },
    { id: "sdk-contract", stages: ["3", "6"], invocation: pnpm(["--filter", "@reserbase/sdk", "check:generated"]) },
    { id: "example-integration", stages: ["2.1", "3"], invocation: pnpm(["verify:stage-3:examples"]) },
    { id: "example-browser", stages: ["2.1", "3"], invocation: pnpm(["test:browser"]) },
    { id: "lambda-artifact", stages: ["0"], invocation: node(["scripts/build-reference-lambda.mjs", "--output", join(output, "lambda")]) },
    { id: "lambda-invocation", stages: ["0"], invocation: pnpm(["--dir", "apps/reference-next", "test:lambda"]) },
    { id: "reference-auth-browser", stages: ["4", "4.1", "4.2"], invocation: pnpm(["--dir", "apps/reference-next", "exec",
      "vitest", "run", "--config", "vitest.config.ts", "test/auth-browser.test.ts", "--no-file-parallelism"]) },
    { id: "interaction-browser", stages: ["4", "4.1", "4.2"], invocation: pnpm(["test:stage-4:browser"]) },
    { id: "caldav-fixtures", stages: ["4.1"], invocation: pnpm(["test:stage-4-1:caldav-client"]) },
    { id: "caldav-client-profiles", stages: ["4.1", "4.2"], invocation: pnpm(["test:stage-4-2:caldav-profiles"]) },
    { id: "delivery-browser", stages: ["5", "5.1", "5.2"], invocation: pnpm(["test:stage-5:browser"]) },
    { id: "delivery-postgres", stages: ["5", "5.1", "5.2"], invocation: pnpm(["test:stage-5:dialect", "--dialect", "postgres"]) },
    { id: "delivery-mysql", stages: ["5", "5.1", "5.2"], invocation: pnpm(["test:stage-5:dialect", "--dialect", "mysql"]) },
    { id: "reference-benchmarks", stages: ["6"], invocation: pnpm(["benchmark:reference", join(output, "benchmarks")]) },
  ];
}

export function requireEvidenceKeys(expected, observed) {
  assert(expected.length > 0 && new Set(expected).size === expected.length
    && expected.length === observed.length && expected.every((key, index) => key === observed[index]),
  "Release evidence is missing, duplicated, or out of order");
}

export function assertReleaseCoverage(steps) {
  const ids = steps.map(({ id }) => id);
  assert(new Set(ids).size === ids.length, "Duplicate release check");
  assert.deepEqual(ids, requiredProofs, "Release coverage is incomplete");
  const stages = new Set(steps.flatMap((step) => step.stages));
  assert.deepEqual([...stages].sort(), [...expectedCoverage].sort(), "Release stage coverage is incomplete");
}

function git(args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"] });
}

function isMissing(error) {
  return error?.code === "ENOENT";
}

async function hasFile(path) {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

function within(rootPath, target) {
  const candidate = relative(rootPath, target);
  return candidate !== ".." && !candidate.startsWith(".." + sep);
}

function markdownText(text) {
  return text.replace(/^```[^\n]*\n[\s\S]*?^```\s*$/gmu, "");
}

function markdownAnchors(document) {
  const counts = new Map();
  const anchors = new Set();
  for (const match of markdownText(document).matchAll(/^#{1,6}\s+(\S.*)$/gmu)) {
    const base = match[1].trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s+/gu, "-");
    const count = counts.get(base) ?? 0;
    anchors.add(count === 0 ? base : `${base}-${count}`);
    counts.set(base, count + 1);
  }
  return anchors;
}

async function verifyLinks(files) {
  let count = 0;
  for (const file of files) {
    const document = markdownText(await readFile(join(root, file), "utf8"));
    for (const match of document.matchAll(/\]\(\s*(<[^>]+>|[^\s)]+)(?:\s+"[^"]*")?\s*\)/gu)) {
      const target = match[1].replace(/^<|>$/gu, "");
      const external = /^[a-z][a-z\d+.-]*:/iu.test(target);
      if (external) {
        const url = new URL(target);
        assert(["https:", "http:", "mailto:"].includes(url.protocol), `Unsupported public link in ${file}`);
      } else {
        const [name, fragment] = target.split("#", 2);
        const path = name === "" ? join(root, file) : resolve(dirname(join(root, file)), decodeURIComponent(name));
        assert(within(root, path) && await hasFile(path), `Broken public link in ${file}: ${target}`);
        if (fragment && /\.md$/iu.test(path)) {
          const destination = await readFile(path, "utf8");
          assert(markdownAnchors(destination).has(decodeURIComponent(fragment)), `Broken public anchor in ${file}: ${target}`);
        }
      }
      count++;
    }
  }
  return count;
}

export async function verifyPublicContents(source) {
  const paths = git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).split("\0").filter(Boolean);
  const privateEntry = (path) => privatePaths.some((prefix) => path === prefix || path.startsWith(prefix + "/"));
  assert(!paths.some(privateEntry), "Private working paths are present in public candidate source");
  for (const path of privatePaths) {
    if (await hasFile(join(root, path))) git(["check-ignore", "-q", "--", path]);
  }
  const publicRefs = git(["for-each-ref", "--format=%(refname)", "refs/heads", "refs/tags", "refs/remotes"])
    .trim().split("\n").filter((ref) => ref && !/^refs\/(?:heads\/|tags\/|remotes\/[^/]+\/)(?:wip|private|checkpoint|checkpoints)(?:\/|$)/u.test(ref));
  assert(git(["log", "--format=%H", "HEAD", ...publicRefs, "--", ...privatePaths]).trim() === "",
    "Private paths exist in reachable public history");
  for (const file of publicDocuments) assert(paths.includes(file), `Missing public document ${file}`);
  const markdown = [...new Set(paths.filter((path) => /\.md$/iu.test(path)))];
  for (const file of markdown) {
    const text = await readFile(join(root, file), "utf8");
    assert(!/ai-docs[\/\\]|\/Users\/|\/private\/tmp\/|(?:claude|codex)\.md|\bAGENTS\.md\b/iu.test(text),
      `Private or machine-local reference in public document ${file}`);
  }
  const license = await readFile(join(root, "LICENSE"), "utf8");
  const notice = await readFile(join(root, "NOTICE"), "utf8");
  assert(/Apache License[\s\S]*Version 2\.0/u.test(license) && notice.trim().length > 0,
    "Apache-2.0 license and attribution are required");
  const release = await readFile(join(root, "RELEASING.md"), "utf8");
  assert(/major versions[\s\S]*minor versions[\s\S]*patch versions/iu.test(release) && /compatib/iu.test(release),
    "Public versioning and compatibility rules are required");
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  assert.equal(manifest.engines.node, "^22.24.0 || >=24.11.0");
  return { source, publicRefs, documents: markdown.length, links: await verifyLinks(markdown), notice: true, license: "Apache-2.0" };
}

function deliveryResources(project) {
  const list = (kind) => execFileSync("docker", [kind, "ls", "-q", ...(kind === "container" ? ["-a"] : []),
    "--filter", `label=com.docker.compose.project=${project}`], { cwd: root, encoding: "utf8", timeout: 30_000 }).trim();
  return Object.fromEntries(["container", "volume", "network"].map((kind) => [kind, list(kind)]));
}

async function settleDeliveryResources(project, stdout) {
  const owned = deliveryResources(project);
  const repair = Object.values(owned).some(Boolean);
  if (repair) {
    execFileSync("docker", ["compose", "--file", "compose.compatibility.yaml", "--project-name", project,
      "down", "--volumes", "--remove-orphans"], { cwd: root, stdio: "inherit", timeout: 60_000 });
    assert(!Object.values(deliveryResources(project)).some(Boolean), "Owned delivery resources remain after cleanup");
  }
  const lines = await readFile(stdout, "utf8").catch((error) => {
    if (!isMissing(error)) throw error;
    return "";
  });
  const ports = lines.split("\n").filter((line) => line.startsWith('{"type":"delivery-resource"'))
    .map(JSON.parse).filter((record) => record.project === project && record.state === "ready").map(({ port }) => port);
  assert(ports.every((port) => Number.isSafeInteger(port) && port > 0 && port <= 65535), "Unexpected delivery port evidence");
  await Promise.all(ports.map(assertClosed));
  return { closedPorts: ports, fallback: repair };
}

async function ledger(output, name, source, expected) {
  const content = await readFile(join(output, name), "utf8");
  const records = content.trim().split("\n").map(JSON.parse);
  const first = records[0];
  const last = records.at(-1);
  assert(first?.type === "manifest" && last?.type === "complete", `Missing ${name} completion`);
  for (const boundary of [first, last]) {
    assert(boundary.commit === source.commit && boundary.digest === source.digest, `Wrong source for ${name}`);
  }
  assert(first.useHistoricalCoverage === false && !records.some((record) => record.state === "failed"),
    `Expected fresh successful evidence in ${name}`);
  requireEvidenceKeys(expected, last.executed);
  assert(records.some((record) => record.type === "resource" && record.state === "removed"
    && record.closedPorts?.length === 2), `Database teardown unverified in ${name}`);
  const containers = records.filter((record) => record.type === "resource" && record.id);
  requireEvidenceKeys(["false 402653184", "false 536870912"], containers.map(({ state }) => state).sort());
  return { records, sha256: createHash("sha256").update(content).digest("hex") };
}

async function runtimeProof(output, source, packages) {
  const { records, sha256 } = await ledger(output, "runtime.jsonl", source, ["runtime"]);
  const reports = records.filter((row) => row.type === "runtime" && row.state === "finished");
  requireEvidenceKeys(["current", "minimum"], reports.map(({ runtime }) => runtime));
  assert(reports.every((row) => row.exitCode === 0 && row.cleanupDiagnostics?.length === 0
    && row.files && row.tests && row.source?.commit === source.commit && row.source.digest === source.digest), "Runtime evidence is incomplete");
  assert(reports[0].version?.startsWith(process.version + " ") && /^v22\.24\.0 linux \S+ ABI 127 SQLite /u.test(reports[1].version),
    "Runtime/version evidence is incomplete");
  const min = records.find((row) => row.type === "runtime" && row.state === "container");
  assert(min?.exitCode === 0 && min.memory === 1152 * 1024 ** 2 && min.oomKilled === false
    && records.some((row) => row.type === "runtime" && row.runtime === "minimum" && row.state === "removed"),
  "Minimum runtime did not complete its owned container lifecycle");
  const packedConsumer = reports[1].packedConsumer;
  assert.equal(packedConsumer?.runtime, "v22.24.0", "Missing minimum-runtime packed consumer");
  assert.deepEqual(packedConsumer.archives, packages.archives.map(({ filename, sha256 }) => ({ filename, sha256 })));
  assert.deepEqual(packedConsumer.consumer, packages.consumer, "Minimum-runtime packed consumer verification differs");
  return { sha256, runtimes: reports.map(({ runtime, version, files, tests }) => ({ runtime, version, files, tests })), packedConsumer };
}

async function databaseProof(output, source, packages) {
  const required = ["migration", "functional", "contention"].flatMap((phase) => targets.map((target) => `${phase}/${target}`));
  const { records, sha256 } = await ledger(output, "database.jsonl", source, required);
  const migration = records.find(({ type, state, phase, target }) =>
    type === "gate" && state === "passed" && phase === "migration" && target === "sqlite-prefix");
  assert.equal(migration?.proof?.applied?.length, packages.consumer.migrations,
    "Packed SQLite migrations differ from the verified database catalog");
  for (const target of targets.filter((target) => target !== "sqlite-prefix")) {
    const migrated = records.find((row) => row.type === "gate" && row.state === "passed"
      && row.phase === "migration" && row.target === target);
    assert.equal(migrated?.proof?.applied?.length, 25, `Migration catalog count differs for ${target}`);
  }
  const plans = records.filter((row) => row.type === "representative-plan");
  const rows = records.filter((row) => row.type === "representative-row");
  assert(plans.length === 8, "Representative plans are incomplete");
  requireEvidenceKeys(plans.flatMap(({ keys }) => keys), rows.map(({ key }) => key));
  assert(rows.length === 400, "Representative release evidence requires 400 fresh cases");
  for (const [index, target] of targets.entries()) {
    assert.equal(rows.filter((row) => row.target === target).length, databaseResults[index]);
  }
  const surfaces = Object.fromEntries(["headless", "browser", "protocol", "contention"].map((surface) => [
    surface, rows.filter(({ key }) => key.split("/")[2] === surface).length,
  ]));
  assert.deepEqual(surfaces, { headless: 124, browser: 23, protocol: 15, contention: 238 });
  return { sha256, gates: required.length, sqliteMigrations: packages.consumer.migrations, representative: rows.length, surfaces };
}

export function packageProof(output) {
  const proof = JSON.parse(output.trim());
  assert(Array.isArray(proof.archives) && proof.archives.length === packageNames.length
    && proof.archives.every((item, index) => {
      const name = packageNames[index];
      return item.package === `@reserbase/${name}` && /^[0-9a-f]{64}$/u.test(item.sha256)
        && /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?(?:\+[a-z0-9.-]+)?$/iu.test(item.version)
        && item.version === proof.archives[0].version && item.filename === `reserbase-${name}-${item.version}.tgz`;
    }),
  "Package archive evidence is incomplete");
  assert(proof.consumer?.nextBuild === true && proof.consumer.sdkImport === true
    && proof.consumer.repeat === 0 && proof.consumer.migrations === 26, "Packed consumer evidence is incomplete");
  assert(proof.bookingDemo?.nextBuild === true && proof.bookingDemo.bookingFlow === true
    && proof.bookingDemo.repeat === 0 && proof.bookingDemo.migrations === proof.consumer.migrations, "Packed booking demo evidence is incomplete");
  return proof;
}

export async function verifyRetainedArchives(directory, proof) {
  assert((await lstat(directory)).isDirectory(), "Expected a regular package archive directory");
  requireEvidenceKeys(proof.archives.map(({ filename }) => filename).sort(), (await readdir(directory)).sort());
  for (const { filename, sha256 } of proof.archives) {
    const path = join(directory, filename);
    assert((await lstat(path)).isFile() && await fileDigest(path) === sha256, `Retained package digest changed: ${filename}`);
  }
}

async function benchmarkProof(output, source, execute) {
  const paths = ["postgres", "mysql"].map((engine) => join(output, "benchmarks", `${engine}-result.json`));
  for (const file of paths) {
    const report = JSON.parse(await readFile(file, "utf8"));
    assert.deepEqual(report.environment.source, source, "Benchmark does not match the release source");
  }
  const comparison = await execute("benchmark-report", ["--experimental-strip-types", "benchmarks/reference/report.ts", "compare", ...paths], runtime);
  const published = await execute("published-benchmark-report", ["--experimental-strip-types", "benchmarks/reference/report.ts", "compare",
    "benchmarks/results/postgres-reference.json", "benchmarks/results/mysql-comparison.json"], runtime);
  return { fresh: JSON.parse(comparison), published: JSON.parse(published) };
}

async function fileDigest(file) {
  assert((await lstat(file)).isFile(), `Expected a regular release evidence file: ${file}`);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function verifyRetainedLambda(directory, proof) {
  assert.deepEqual(await lambdaArtifactProof(directory), proof, "Retained Lambda artifact changed");
}

async function priorReleaseProgress(output, ledgerPath, source) {
  assert((await lstat(ledgerPath)).isFile(), "Release evidence ledger must be a regular file");
  const records = (await readFile(ledgerPath, "utf8")).trim().split("\n").map(JSON.parse);
  const manifest = records[0];
  assert(manifest?.type === "manifest" && manifest.commit === source.commit && manifest.digest === source.digest,
    "Resume requires the exact original release source");
  assert.equal(manifest.runtime, process.version, "Resume requires the original current runtime");
  requireEvidenceKeys(requiredProofs, manifest.expected);
  assert(!records.some((row) => row.type === "complete"), "Release evidence is already complete");
  const passed = records.filter((record) => record.type === "step" && record.state === "passed");
  if (passed.length > 0) requireEvidenceKeys(requiredProofs.slice(0, passed.length), passed.map(({ id }) => id));
  let packages;
  let lambda;
  for (const receipt of passed) {
    const attempt = receipt.attempt;
    assert(Number.isSafeInteger(attempt) && attempt > 0, "Release resume evidence has an invalid attempt");
    const directory = join(output, `attempt-${attempt}`);
    await privateOutputDirectory(directory);
    if (receipt.id === "public-contents") {
      await verifyPublicContents(source);
      continue;
    }
    assert.equal(receipt.logSha256, await fileDigest(join(directory, `${receipt.id}.log`)), "Release log changed before resume");
    assert.equal(receipt.stdoutSha256, await fileDigest(join(directory, `${receipt.id}.stdout`)), "Release stdout changed before resume");
    if (receipt.id === "package-contents") {
      const proof = packageProof(await readFile(join(directory, `${receipt.id}.stdout`), "utf8"));
      const archives = join(directory, "packages");
      await verifyRetainedArchives(archives, proof);
      assert.deepEqual(receipt.proof, { ...proof, directory: relative(output, archives) });
      packages = { proof, directory: archives };
    }
    if (receipt.id === "lambda-artifact") {
      const artifact = join(directory, "lambda");
      const { directory: retainedAt, ...proof } = receipt.proof ?? {};
      assert.equal(retainedAt, relative(output, artifact));
      await verifyRetainedLambda(artifact, proof);
      lambda = { proof, directory: artifact };
    }
    if (receipt.id === "lambda-invocation") assert.deepEqual(receipt.proof, lambda.proof);
    if (receipt.id === "runtime-verification") assert.deepEqual(receipt.proof, await runtimeProof(directory, source, packages.proof));
    if (receipt.id === "database-verification") assert.deepEqual(receipt.proof, await databaseProof(directory, source, packages.proof));
  }
  return { executed: passed.map(({ id }) => id), attempt: 2 + records.filter(({ type }) => type === "resume").length,
    packages, lambda };
}

async function main() {
  const { values } = parseArgs({ options: { output: { type: "string" }, plan: { type: "boolean" }, resume: { type: "boolean" } } });
  const requested = resolve(values.output ?? "release-evidence");
  if (values.plan) {
    const steps = releaseSteps(join(requested, "attempt-1"));
    assertReleaseCoverage(steps);
    process.stdout.write(JSON.stringify(steps, null, 2) + "\n");
    return;
  }
  assert(values.output, "Use --output with a new evidence directory outside the checkout");
  const output = join(await realpath(dirname(requested)), basename(requested));
  assert(!within(await realpath(root), output), "Use --output with a new evidence directory outside the checkout");
  if (!values.resume) await mkdir(output, { mode: 0o700 });
  await privateOutputDirectory(output);
  const ledgerPath = join(output, "release.jsonl");
  if (!values.resume) await writeFile(ledgerPath, "", { flag: "wx", mode: 0o600 });
  const write = (record) => appendFile(ledgerPath, JSON.stringify(record) + "\n");
  const abort = new AbortController();
  const interrupt = () => abort.abort(new Error("Release verification interrupted"));
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  const environment = { ...process.env, NO_COLOR: "1", NEXT_TELEMETRY_DISABLED: "1" };
  try {
    const source = await archiveSource();
    const { attempt, executed, packages: priorPackages, lambda: priorLambda } = values.resume
      ? await priorReleaseProgress(output, ledgerPath, source) : { attempt: 1, executed: [] };
    let packages = priorPackages;
    let lambda = priorLambda;
    const runDirectory = join(output, `attempt-${attempt}`);
    await mkdir(runDirectory, { mode: 0o700 });
    const steps = releaseSteps(runDirectory);
    assertReleaseCoverage(steps);
    if (process.platform === "darwin" && environment.AGENT_BROWSER_EXECUTABLE_PATH === undefined) {
      await access(chrome);
      environment.AGENT_BROWSER_EXECUTABLE_PATH = chrome;
    }
    if (values.resume) await write({ type: "resume", ...source, attempt, executed, startedAt: new Date().toISOString() });
    else await write({ type: "manifest", ...source, runtime: process.version, stages: expectedCoverage, expected: requiredProofs,
      startedAt: new Date().toISOString() });
    async function execute(id, args, command, extraEnvironment = {}, baseEnvironment = environment) {
      const log = join(runDirectory, `${id}.log`);
      const stdout = join(runDirectory, `${id}.stdout`);
      await writeFile(log, "", { flag: "wx", mode: 0o600 });
      await writeFile(stdout, "", { flag: "wx", mode: 0o600 });
      const result = await executeVerificationCommand({
        command, arguments: args, cwd: root, environment: { ...baseEnvironment, ...extraEnvironment }, abortSignal: abort.signal,
        onStdout(chunk) { appendFileSync(stdout, chunk); appendFileSync(log, chunk); },
        onStderr(chunk) { appendFileSync(log, chunk); },
      });
      assert(result.exitCode === 0 && result.cleanupDiagnostics.length === 0, `${id} command failed. See ${log}`);
      return readFile(stdout, "utf8");
    }
    for (const step of steps.slice(executed.length)) {
      abort.signal.throwIfAborted();
      const startedAt = new Date().toISOString();
      const exampleDatabases = step.id === "example-integration";
      const project = ["example-integration", "delivery-postgres", "delivery-mysql"].includes(step.id)
        ? `reserbase-release-${randomBytes(8).toString("hex")}` : undefined;
      const scratch = ["package-contents", "lambda-invocation"].includes(step.id)
        ? join(runDirectory, `${step.id}-scratch`) : undefined;
      await write({ type: "step", state: "started", id: step.id, attempt, startedAt, stages: step.stages, project, scratch });
      process.stdout.write(`[${step.id}] started\n`);
      try {
        let stdout;
        let ownsScratch = false;
        let ownsProject = false;
        try {
          if (project !== undefined) {
            assert(!Object.values(deliveryResources(project)).some(Boolean), "Registered release project already exists");
            ownsProject = true;
          }
          if (scratch !== undefined) {
            await mkdir(scratch, { mode: 0o700 });
            ownsScratch = true;
          }
          if (exampleDatabases) {
            stdout = await withDatabases(["postgres", "mysql"], (resource) => write({
              type: "resource", id: step.id, attempt, ...resource,
            }), ({ environment: databaseEnvironment }) => execute(
              step.id, step.invocation[1], step.invocation[0], databaseEnvironment,
            ), { project, signal: abort.signal });
          } else if (step.invocation !== undefined) {
            const args = step.id === "runtime-verification"
              ? [...step.invocation[1], "--packed-archives", packages.directory] : step.invocation[1];
            if (step.id === "lambda-invocation") await verifyRetainedLambda(lambda.directory, lambda.proof);
            stdout = await execute(step.id, args, step.invocation[0], {
              ...(project === undefined ? {} : { RESERBASE_DELIVERY_PROJECT: project }),
              ...(step.id === "package-contents" ? {
                RESERBASE_PACKAGE_VERIFICATION_ROOT: scratch,
                RESERBASE_PACKAGE_ARTIFACTS: join(runDirectory, "packages"),
              } : {}),
              ...(step.id === "lambda-invocation" ? { RESERBASE_LAMBDA_ARTIFACT: lambda.directory } : {}),
            }, step.id === "lambda-invocation" ? lambdaEnvironment(scratch)
              : step.id === "lambda-artifact" ? lambdaEnvironment(runDirectory) : environment);
          }
        } finally {
          if (ownsScratch) {
            await rm(scratch, { recursive: true, force: true });
            assert(!await hasFile(scratch), "Owned release scratch remains after cleanup");
            await write({ type: "resource", id: step.id, attempt, scratch, state: "removed" });
          }
          if (ownsProject) {
            const resource = await settleDeliveryResources(project, join(runDirectory, `${step.id}.stdout`));
            if (!exampleDatabases && stdout !== undefined) {
              assert.equal(resource.closedPorts.length, 1, "Delivery command did not record its database listener");
            }
            await write({ type: "resource", id: step.id, attempt, project, state: "settled", ...resource });
          }
        }
        let proof;
        if (step.id === "public-contents") proof = await verifyPublicContents(source);
        if (step.id === "package-contents") {
          const parsed = packageProof(stdout);
          const directory = join(runDirectory, "packages");
          await verifyRetainedArchives(directory, parsed);
          packages = { proof: parsed, directory };
          proof = { ...parsed, directory: relative(output, directory) };
        }
        if (step.id === "lambda-artifact") {
          const parsed = JSON.parse(stdout.trim().split("\n").at(-1));
          assert.deepEqual(parsed.source, source, "Lambda artifact source differs from the release source");
          const directory = join(runDirectory, "lambda");
          const artifact = { sha256: parsed.sha256, files: parsed.files };
          await verifyRetainedLambda(directory, artifact);
          lambda = { proof: artifact, directory };
          proof = { ...artifact, directory: relative(output, directory) };
        }
        if (step.id === "lambda-invocation") {
          await verifyRetainedLambda(lambda.directory, lambda.proof);
          proof = lambda.proof;
        }
        if (step.id === "runtime-verification") proof = await runtimeProof(runDirectory, source, packages.proof);
        if (step.id === "database-verification") proof = await databaseProof(runDirectory, source, packages.proof);
        if (step.id === "reference-benchmarks") proof = await benchmarkProof(runDirectory, source, execute);
        const logs = step.invocation === undefined ? {} : {
          logSha256: await fileDigest(join(runDirectory, `${step.id}.log`)),
          stdoutSha256: await fileDigest(join(runDirectory, `${step.id}.stdout`)),
        };
        assert.deepEqual(await archiveSource(), source, "Release source changed during verification");
        await write({ type: "step", state: "passed", id: step.id, attempt, startedAt, completedAt: new Date().toISOString(), proof, ...logs });
        executed.push(step.id);
        process.stdout.write(`[${step.id}] passed\n`);
      } catch (cause) {
        await write({ type: "step", state: abort.signal.aborted ? "interrupted" : "failed",
          id: step.id, attempt, startedAt, completedAt: new Date().toISOString() });
        throw new Error(`Release check failed: ${step.id}`, { cause });
      }
    }
    abort.signal.throwIfAborted();
    requireEvidenceKeys(requiredProofs, executed);
    await verifyRetainedArchives(packages.directory, packages.proof);
    await verifyRetainedLambda(lambda.directory, lambda.proof);
    await write({ type: "complete", ...source, executed, packageDirectory: relative(output, packages.directory),
      lambdaDirectory: relative(output, lambda.directory), lambdaSha256: lambda.proof.sha256,
      completedAt: new Date().toISOString() });
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : "Release verification failed"}\n`);
    if (process.env.RESERBASE_RELEASE_DEBUG === "1") console.error(error);
    process.exitCode = 1;
  });
}
