import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readlink, readdir, realpath, rename, rm, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { archiveSource } from "./verify-representative-scenarios.mjs";

const root = resolve(import.meta.dirname, "..");
const privateName = /^(?:\.env(?:\..*)?|\.npmrc|\.git|\.aws|\.agents|\.codex|ai-docs|(?:agents|claude|gemini)\.md)$/iu;
const privateExtension = /\.(?:sqlite3?|db)(?:-(?:journal|shm|wal))?$|\.(?:pem|key|p12|pfx)$/iu;
const forbiddenContent = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----(?:\r?\n|\\n)[A-Za-z0-9+/]{32}|STAGE_4_1_BROWSER_FIXTURE_INVALID|Stage 4\.1 fixture requires isolated test storage\./u;
const sqliteHeader = Buffer.from("SQLite format 3\0");

function within(parent, target) {
  const entry = relative(parent, target);
  return entry !== ".." && !entry.startsWith(".." + sep) && !isAbsolute(entry);
}

function assertSourceEntry(path) {
  assert(!path.split("/").some((name) => privateName.test(name) || privateExtension.test(name)),
    `Private file name in Lambda build input: ${path}`);
}

export async function privateOutputDirectory(path) {
  const info = await lstat(path);
  const uid = process.getuid?.();
  assert(info.isDirectory() && (info.mode & 0o077) === 0
    && (uid === undefined || info.uid === uid), "Use an owner-only output directory.");
  const physicalPath = await realpath(path);
  for (let parent = dirname(physicalPath); uid !== undefined; parent = dirname(parent)) {
    const details = await lstat(parent);
    const systemStickyParent = details.uid === 0 && (details.mode & 0o1000) !== 0;
    assert((details.uid === uid || details.uid === 0) && ((details.mode & 0o022) === 0 || systemStickyParent),
      "The output directory requires a protected directory ancestry.");
    if (parent === dirname(parent)) break;
  }
  return physicalPath;
}

export function lambdaEnvironment(parent) {
  return {
    PATH: process.env.PATH,
    HOME: parent,
    TMPDIR: parent,
    XDG_CONFIG_HOME: parent,
    npm_config_cache: join(parent, "npm-cache"),
    CI: "1",
    NO_COLOR: "1",
    NEXT_TELEMETRY_DISABLED: "1",
  };
}

export async function lambdaArtifactProof(directory) {
  return inspectLambdaArtifact(directory, false);
}

async function inspectLambdaArtifact(directory, pruneDangling) {
  const base = await realpath(directory);
  assert((await lstat(directory)).isDirectory(), "Invalid Lambda artifact directory");
  assert((await lstat(join(base, "server-functions", "default", "index.mjs"))).isFile(),
    "Missing Lambda default function");
  const hash = createHash("sha256");
  let files = 0;
  async function walk(folder) {
    for (const name of (await readdir(folder)).sort()) {
      const path = join(folder, name);
      const entry = relative(base, path);
      assertSourceEntry(entry.split(sep).join("/"));
      assert(!name.includes("stage-4-1-browser-fixture"), `Test fixture in Lambda artifact: ${entry}`);
      const info = await lstat(path);
      let link;
      if (info.isSymbolicLink()) {
        link = await readlink(path);
        assert(!isAbsolute(link) && within(base, resolve(folder, link)), `External Lambda artifact link: ${entry}`);
        const target = await realpath(path).catch((error) => {
          if (error?.code !== "ENOENT") throw error;
        });
        if (target === undefined && pruneDangling) {
          // Next.js can retain links to graph members omitted by standalone tracing.
          await unlink(path);
          continue;
        }
        assert(target !== undefined && within(base, target), `Invalid Lambda artifact link: ${entry}`);
      }
      hash.update(JSON.stringify([entry, info.mode]) + "\0");
      if (info.isDirectory()) {
        await walk(path);
      } else if (link !== undefined) {
        hash.update(link + "\0");
      } else {
        assert(info.isFile(), `Unsupported Lambda artifact entry: ${entry}`);
        const content = createHash("sha256");
        let boundary = "";
        let head = Buffer.alloc(0);
        for await (const chunk of createReadStream(path)) {
          if (head.length < sqliteHeader.length) {
            head = Buffer.concat([head, chunk.subarray(0, sqliteHeader.length - head.length)]);
            assert(!head.equals(sqliteHeader), `SQLite database in Lambda artifact: ${entry}`);
          }
          const text = boundary + chunk.toString("latin1");
          assert(!forbiddenContent.test(text), `Private content in Lambda artifact: ${entry}`);
          boundary = text.slice(-128);
          content.update(chunk);
        }
        hash.update(content.digest("hex") + "\0");
        files += 1;
      }
    }
  }
  await walk(base);
  return { sha256: hash.digest("hex"), files };
}

function runPnpm(args, cwd, env, signal) {
  signal.throwIfAborted();
  return new Promise((complete, reject) => {
    const grouped = process.platform !== "win32";
    const child = spawn("pnpm", args, { cwd, env, detached: grouped, stdio: "inherit" });
    let deadline;
    const stop = (signal) => {
      if (child.pid === undefined) return;
      try {
        if (grouped) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch (error) {
        if (error?.code !== "ESRCH") reject(error);
      }
    };
    const abort = () => {
      stop("SIGTERM");
      deadline = setTimeout(() => stop("SIGKILL"), 2_000);
      deadline.unref();
    };
    signal.addEventListener("abort", abort, { once: true });
    child.once("error", reject);
    child.once("close", (code, exitSignal) => {
      signal.removeEventListener("abort", abort);
      clearTimeout(deadline);
      if (signal.aborted) {
        stop("SIGKILL");
        reject(signal.reason);
      } else if (code === 0) complete();
      else reject(new Error(`Lambda build command failed: pnpm ${args.join(" ")} exited ${code ?? exitSignal}`));
    });
  });
}

async function main() {
  const { values } = parseArgs({ options: { output: { type: "string" } } });
  assert(values.output, "Use --output with a new artifact directory outside the checkout.");
  const requested = resolve(values.output);
  const parent = await privateOutputDirectory(dirname(requested));
  const output = join(parent, basename(requested));
  assert(!within(await realpath(root), output), "Use an artifact directory outside the checkout.");
  const scratch = await mkdtemp(join(parent, "lambda-build-"));
  const snapshot = join(scratch, "source");
  const abort = new AbortController();
  const interrupt = () => abort.abort(new Error("Lambda build interrupted."));
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    await mkdir(snapshot, { mode: 0o700 });
    const source = await archiveSource(snapshot, { checkPath: assertSourceEntry, trackedOnly: true });
    const environment = lambdaEnvironment(scratch);
    for (const args of [["install", "--frozen-lockfile"], ["--dir", "apps/reference-next", "exec", "open-next", "build"]]) {
      await runPnpm(args, snapshot, environment, abort.signal);
    }
    abort.signal.throwIfAborted();
    assert.deepEqual(await archiveSource(undefined, { trackedOnly: true }), source, "Lambda build source changed.");
    const artifact = join(snapshot, "apps/reference-next", ".open-next");
    const proof = await inspectLambdaArtifact(artifact, true);
    assert.deepEqual(await lambdaArtifactProof(artifact), proof, "Lambda artifact changed during inspection.");
    await lstat(output).then(() => { throw new Error("Lambda artifact output already exists."); }, (error) => {
      if (error?.code !== "ENOENT") throw error;
    });
    await rename(artifact, output);
    process.stdout.write(JSON.stringify({ source, ...proof }) + "\n");
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    await rm(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : "Lambda build failed"}\n`);
    process.exitCode = 1;
  });
}
