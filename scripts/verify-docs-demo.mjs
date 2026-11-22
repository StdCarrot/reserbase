import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { cp, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { assertClosed } from "./verify-representative-scenarios.mjs";
import { executeVerificationCommand } from "./verification-process.mjs";

const packages = ["cli", "core", "typeorm", "server", "next", "auth", "sdk"];

async function loopbackPort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  const closed = once(server, "close");
  server.close();
  await closed;
  return port;
}

export async function verifyBookingDemo(options) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    return await runBookingDemo(options, controller.signal);
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}

async function runBookingDemo({ scratch, tarballs, version }, signal) {
  const cwd = join(scratch, "booking-demo");
  await cp(new URL("../docs/en/booking-demo/", import.meta.url), cwd, { recursive: true });
  const port = await loopbackPort();
  const origin = `http://127.0.0.1:${port}`;
  const demoEnvironment = {
    RESERBASE_DATABASE_PATH: "./demo.sqlite", RESERBASE_DEMO_ORIGIN: origin,
    RESERBASE_DEMO_KEY: randomBytes(32).toString("base64url"),
    RESERBASE_DEMO_PASSWORD: randomBytes(24).toString("base64url"),
  };
  const database = join(cwd, "demo.sqlite");
  await writeFile(join(cwd, ".env.local"),
    Object.entries(demoEnvironment).map(([key, value]) => `${key}=${value}\n`).join(""),
    { mode: 0o600, flag: "wx" });
  const environment = {
    ...process.env, NODE_PATH: undefined, NODE_OPTIONS: undefined,
    CI: "1", NEXT_TELEMETRY_DISABLED: "1", RESERBASE_VERSION: version, ...demoEnvironment,
  };
  async function run(command, args, env = environment) {
    signal.throwIfAborted();
    const result = await executeVerificationCommand({
      command, arguments: args, cwd, environment: env, abortSignal: signal, timeoutMs: 240_000,
    });
    assert.deepEqual(result.cleanupDiagnostics, [], `${command} cleanup`);
    assert.equal(result.exitCode, 0, `${command} ${args.join(" ")} failed\n${result.stderr}\n${result.stdout}`);
    return result.stdout;
  }

  await run("node", ["scripts/use-local-packs.mjs", scratch]);
  await run("pnpm", ["install"]);
  const lockfile = await readFile(join(cwd, "pnpm-lock.yaml"), "utf8");
  for (const name of packages) {
    const archive = tarballs[`@reserbase/${name}`];
    assert(lockfile.includes(`file:${relative(cwd, archive)}`), `Booking demo did not install packed ${name}`);
  }
  const preview = JSON.parse(await run("pnpm", ["exec", "reserbase", "migrate", "--dry-run"]));
  assert.equal(preview.mode, "preview");
  assert.equal(preview.dialect, "sqlite");
  assert(preview.packageMigrationCount > 0);
  await assert.rejects(stat(database), { code: "ENOENT" });
  const applied = JSON.parse(await run("pnpm", ["exec", "reserbase", "migrate", "--apply"]));
  assert.equal(applied.mode, "apply");
  assert.equal(applied.appliedMigrationCount, preview.packageMigrationCount);
  const repeated = JSON.parse(await run("pnpm", ["exec", "reserbase", "migrate", "--apply"]));
  assert.equal(repeated.mode, "apply");
  assert.equal(repeated.appliedMigrationCount, 0);
  await run("node", ["scripts/seed.mjs"]);
  await run("pnpm", ["build"]);
  await stat(join(cwd, ".next", "BUILD_ID"));

  const controller = new AbortController();
  const serverRun = executeVerificationCommand({
    command: "pnpm", arguments: ["exec", "next", "start", "--hostname", "127.0.0.1", "--port", String(port)],
    cwd, environment, listenerPaths: [origin], abortSignal: AbortSignal.any([signal, controller.signal]), timeoutMs: 120_000,
  });
  let exited;
  const finalServerRun = serverRun.then((result) => { exited = result; return result; });
  try {
    const deadline = Date.now() + 30_000;
    let ready = false;
    while (Date.now() < deadline && exited === undefined) {
      signal.throwIfAborted();
      const response = await fetch(`${origin}/api/booking-demo/sign-in`, {
        signal: AbortSignal.timeout(1000),
      }).catch(() => undefined);
      if (response?.status === 405) {
        ready = true;
        break;
      }
      await delay(100);
    }
    assert(ready, `Booking demo production server did not respond\n${exited?.stderr ?? ""}\n${exited?.stdout ?? ""}`);
    const fromFile = { ...environment };
    for (const key of Object.keys(demoEnvironment)) delete fromFile[key];
    const proof = await run("node", ["--env-file=.env.local", "scripts/verify.mjs"], fromFile);
    assert.match(proof, /^Booking flow passed\b/mu);
  } finally {
    controller.abort();
    const result = await finalServerRun;
    assert.deepEqual(result.cleanupDiagnostics, [], "Booking demo production server cleanup");
    await assertClosed(port);
  }
  return { migrations: applied.appliedMigrationCount, repeat: repeated.appliedMigrationCount, nextBuild: true, bookingFlow: true };
}
