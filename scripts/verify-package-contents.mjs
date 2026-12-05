import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { verifyBookingDemo } from "./verify-docs-demo.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const packages = ["admin", "auth", "caldav", "cli", "core", "next", "notifications",
  "payments", "sdk", "server", "testing", "typeorm"];
const engine = "^22.24.0 || >=24.11.0";
const peers = {
  admin: { react: "^19.2.0", "react-dom": "^19.2.0" },
  auth: { typeorm: "^1.1.4" },
  next: { next: "^16.4.5", react: "^19.2.0", "react-dom": "^19.2.0" },
  typeorm: { "better-sqlite3": "^13.2.0", mysql2: "^3.23.1", pg: "^8.22.0", typeorm: "^1.1.4" },
};

function command(file, args, cwd = root, env = process.env) {
  return execFileSync(file, args, { cwd, env, encoding: "utf8",
    timeout: 240_000, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}

function validate(name, manifest, files, version) {
  const label = `@reserbase/${name}`;
  assert.equal(manifest.name, label);
  assert.equal(manifest.version, version, `${label} version`);
  assert.equal(manifest.private, undefined);
  assert.equal(manifest.license, "Apache-2.0", `${label} license metadata`);
  assert.deepEqual(manifest.engines, { node: engine });
  assert.equal(manifest.type, "module");
  assert.deepEqual(manifest.peerDependencies ?? {}, peers[name] ?? {});
  assert.deepEqual(manifest.peerDependenciesMeta ?? {}, name === "typeorm"
    ? Object.fromEntries(["better-sqlite3", "mysql2", "pg"].map((driver) => [driver, { optional: true }]))
    : {});
  assert.equal(new Set(files).size, files.length, `${label} duplicate archive entry`);
  for (const required of ["package.json", "LICENSE", "NOTICE"]) {
    assert(files.includes(required), `${label} missing ${required}`);
  }
  const extraWorkers = name === "testing"
    ? ["dist/stage-5/process-interruption-worker.mjs", "dist/release/process-worker.mjs"] : [];
  const declared = name === "core" || name === "typeorm" ? ["NOTICE", "dist/**/*.d.ts", "dist/**/*.js"] : ["NOTICE", "dist"];
  assert.deepEqual(manifest.files, declared);
  for (const file of files) {
    assert(["package.json", "LICENSE", "NOTICE"].includes(file)
      || (/^dist\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+(?:\.d\.ts|\.js)$/iu.test(file)
        && !/(?:^|\/)(?:node_modules|private|fixtures|__tests__|cache)(?:\/|$)/iu.test(file))
      || extraWorkers.includes(file), `${label} unexpected archive entry ${file}`);
  }
  for (const worker of extraWorkers) assert(files.includes(worker), `${label} missing ${worker}`);
  const extras = { cli: "./runtime", server: "./booking-host", testing: "./tenant-isolation-contract" };
  assert.deepEqual(Object.keys(manifest.exports), [".", ...(extras[name] ? [extras[name]] : [])]);
  for (const [key, targets] of Object.entries(manifest.exports)) {
    const stem = key === "." ? "index" : key.slice(2);
    assert.deepEqual(targets, {
      types: `./dist/${stem}.d.ts`, import: `./dist/${stem}.js`, default: `./dist/${stem}.js`,
    });
    for (const target of Object.values(targets)) assert(files.includes(target.slice(2)), `${label} missing ${target}`);
  }
  assert.equal(manifest.types, manifest.exports["."].types);
  assert.deepEqual(manifest.bin, name === "cli" ? { reserbase: "./dist/bin.js" } : undefined);
  if (name === "cli") assert(files.includes("dist/bin.js"), "Missing CLI executable");
  for (const section of ["dependencies", "optionalDependencies", "devDependencies", "peerDependencies"]) {
    for (const [dependency, range] of Object.entries(manifest[section] ?? {})) {
      assert(!/^(?:workspace|catalog|link|file):/.test(range), `${label} unresolved dependency ${dependency}`);
      if (dependency.startsWith("@reserbase/")) {
        assert(packages.includes(dependency.slice("@reserbase/".length)), `${label} private dependency ${dependency}`);
        assert.equal(range, version, `${label} misaligned dependency ${dependency}`);
      }
    }
  }
}

function assertNoPrivateKey(content) {
  assert(!/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----\r?\n[A-Za-z0-9+/]{32}/u.test(content),
    "Archive contains private key material");
}

function selfTest() {
  const manifest = {
    name: "@reserbase/core", version: "1.0.0", license: "Apache-2.0", type: "module",
    engines: { node: engine }, files: ["NOTICE", "dist/**/*.d.ts", "dist/**/*.js"], types: "./dist/index.d.ts",
    exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js", default: "./dist/index.js" } },
  };
  const files = ["package.json", "LICENSE", "NOTICE", "dist/index.js", "dist/index.d.ts"];
  const verify = (updates, entries = files) => validate("core", { ...manifest, ...updates }, entries, "1.0.0");
  verify({});
  assert.throws(() => assertNoPrivateKey("-----BEGIN PRIVATE KEY-----\n" + "A".repeat(64)),
    /private key material/u);
  assert.throws(() => verify({ license: undefined }), /license metadata/u);
  assert.throws(() => verify({}, files.filter((file) => file !== "LICENSE")), /missing LICENSE/u);
  assert.throws(() => verify({}, files.filter((file) => file !== "dist\/index.js")), /missing .*index.js/u);
  for (const file of ["ai-docs/brief.md", "AGENTS.md", "dist/.tsbuildinfo", "dist/fixtures/token.js",
    "dist/.env", "dist/../secrets.js", "dist/index.js.map"]) {
    assert.throws(() => verify({}, [...files, file]), /unexpected archive entry/u);
  }
  assert.throws(() => verify({ dependencies: { "@reserbase/sdk": "workspace:*" } }), /unresolved dependency/u);
  assert.throws(() => verify({ dependencies: { "@reserbase/sdk": "2.0.0" } }), /misaligned dependency/u);
}

async function workspaceVersions(names) {
  const workspace = await readFile(join(root, "pnpm-workspace.yaml"), "utf8");
  const config = /^catalog:\n((?:  .+\n)+)/mu.exec(workspace)?.[1] ?? "";
  return Object.fromEntries(names.map((name) => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = new RegExp(`^  (?:['"])?${escaped}(?:['"])?: ([^\\s]+)$`, "mu").exec(config);
    assert(match, `Missing catalog entry for ${name}`);
    return [name, match[1].replace(/^['"]|['"]$/g, "")];
  }));
}

async function runConsumer(scratch, tarballs) {
  const host = join(scratch, "consumer");
  await mkdir(join(host, "app"), { recursive: true });
  const write = (path, body) => writeFile(join(host, path), body);
  const external = await workspaceVersions([
    "@types/node", "@types/react", "@types/react-dom", "better-sqlite3",
    "next", "react", "react-dom", "typeorm", "typescript",
  ]);
  const packed = Object.fromEntries(Object.entries(tarballs).map(([name, tarball]) =>
    [name, `file:${relative(host, tarball)}`]));
  const directPackages = ["admin", "cli", "core", "next", "sdk", "server", "typeorm"]
    .map((name) => `@reserbase/${name}`);
  await write("package.json", JSON.stringify({
    name: "reserbase-packed-consumer", private: true, type: "module",
    packageManager: JSON.parse(await readFile(join(root, "package.json"), "utf8")).packageManager,
    dependencies: {
      ...external,
      ...Object.fromEntries(directPackages.map((name) => [name, packed[name]])),
    },
  }));
  await write("pnpm-workspace.yaml", [
    "pmOnFail: error",
    "allowBuilds:", "  argon2: true", "  better-sqlite3: false",
    "overrides:",
    ...Object.entries(packed).map(([name, path]) => `  ${JSON.stringify(name)}: ${JSON.stringify(path)}`),
    "",
  ].join("\n"));
  await write("app/layout.tsx", 'import type { ReactNode } from "react";\nexport default function Layout({ children }: { children: ReactNode }) { return <html><body>{children}</body></html>; }\n');
  await write("app/page.tsx", 'export default function Page() { return <main>Reserbase consumer</main>; }\n');
  const nextConfig = 'export default { poweredByHeader: false, serverExternalPackages: ["typeorm"] };\n';
  await write("next.config.mjs", nextConfig);
  const env = { ...process.env, CI: "1", NEXT_TELEMETRY_DISABLED: "1",
    RESERBASE_DATABASE_PATH: join(host, "consumer.sqlite"),
    RESERBASE_OPERATIONAL_PROBE_TOKEN: randomBytes(32).toString("base64url") };
  command("pnpm", ["install", "--prefer-offline", "--no-frozen-lockfile"], host, env);
  const lock = await readFile(join(host, "pnpm-lock.yaml"), "utf8");
  for (const [name, dependency] of Object.entries(packed)) {
    if (name === "@reserbase/testing") continue;
    assert(lock.includes(dependency), `Missing local pack ${dependency}`);
  }
  const cli = (...args) => command("pnpm", ["exec", "reserbase", ...args], host, env);
  const preview = cli("init", "--dry-run");
  const review = /^Review: ([a-f0-9]{64})$/mu.exec(preview)?.[1];
  assert(review, "Missing CLI review digest");
  cli("init", "--apply", review);
  assert.match(cli("init"), /No installation changes/u);
  assert.equal(await readFile(join(host, "next.config.mjs"), "utf8"), nextConfig);
  const adminPackage = join(host, "node_modules", "@reserbase", "admin");
  const disabledAdminPackage = join(scratch, "consumer-admin-package");
  await rename(adminPackage, disabledAdminPackage);
  try {
    assert.throws(() => cli("check"), (error) => {
      assert.equal(error.status, 1);
      const report = JSON.parse(error.stdout);
      assert.equal(report.ok, false);
      assert.deepEqual(report.missingEnvironment, []);
      assert.deepEqual(report.compatibility.packages.find(({ name }) => name === "@reserbase/admin"),
        { name: "@reserbase/admin", status: "MISSING" });
      return true;
    });
  } finally {
    await rename(disabledAdminPackage, adminPackage);
  }
  assert.equal(JSON.parse(cli("check")).ok, true);
  assert.equal(JSON.parse(cli("compatibility")).ok, true);
  const migration = JSON.parse(cli("migrate", "--dry-run"));
  assert.equal(migration.packageMigrationCount, 26, "Packed SQLite migration catalog is incomplete");
  await assert.rejects(stat(env.RESERBASE_DATABASE_PATH), { code: "ENOENT" });
  assert.equal(JSON.parse(cli("migrate", "--apply")).appliedMigrationCount, migration.packageMigrationCount);
  assert.equal(JSON.parse(cli("migrate", "--apply")).appliedMigrationCount, 0);
  command("node", ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import SQLite from "better-sqlite3";
    import { createReserbaseClient } from "@reserbase/sdk";
    assert.equal(typeof createReserbaseClient, "function");
    const db = new SQLite(process.env.RESERBASE_DATABASE_PATH, { readonly: true });
    try {
      assert.equal(db.prepare("SELECT sqlite_version() AS version").get().version, "3.54.1");
      assert.equal(db.prepare("SELECT COUNT(*) AS count FROM migrations").get().count, ${migration.packageMigrationCount});
    } finally { db.close(); }
  `], host, env);
  command("pnpm", ["exec", "next", "build"], host, env);
  await stat(join(host, ".next", "BUILD_ID"));
  await verifyPackedHttp(host, env, migration.packageMigrationCount);
  return { migrations: migration.packageMigrationCount, repeat: 0, nextBuild: true, sdkImport: true };
}

async function verifyPackedHttp(host, env, migrations) {
  const processHandle = spawn(process.execPath, [
    join(host, "node_modules/next/dist/bin/next"), "start", "--hostname", "127.0.0.1", "--port", "0",
  ], { cwd: host, env, stdio: ["ignore", "pipe", "pipe"] });
  const stopped = once(processHandle, "close");
  let output = "";
  for (const stream of [processHandle.stdout, processHandle.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => { output += chunk; });
  }
  const timeout = new AbortController();
  try {
    const origin = await Promise.race([
      (async () => {
        while (true) {
          const address = /http:\/\/127\.0\.0\.1:[1-9]\d*/u.exec(output)?.[0];
          if (address && /Ready in/u.test(output)) return address;
          await delay(50, undefined, { signal: timeout.signal });
        }
      })(),
      stopped.then(() => { throw new Error(`Packed Next host exited: ${output}`); }),
      delay(30_000, undefined, { signal: timeout.signal }).then(() => {
        throw new Error(`Packed Next host did not become ready: ${output}`);
      }),
    ]);
    command(process.execPath, ["--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { createReserbaseClient } from "@reserbase/sdk";
      const sdk = createReserbaseClient({ baseUrl: process.argv[1] + "/api/reserbase/v1" });
      const signal = AbortSignal.timeout(10_000);
      assert.equal((await sdk.diagnosticsLiveness({ signal })).status, 200);
      for (const path of ["readiness", "migrations"]) {
        const response = await fetch(process.argv[1] + "/api/reserbase/v1/" + path, { signal });
        assert.equal(response.status, 404);
        assert.equal(response.headers.get("cache-control"), "no-store");
      }
      const headers = { authorization: "Bearer " + process.env.RESERBASE_OPERATIONAL_PROBE_TOKEN };
      assert.equal((await sdk.diagnosticsReadiness({ headers, signal })).status, 200);
      assert.equal((await fetch(process.argv[1], { signal })).headers.has("x-powered-by"), false);
      const result = await sdk.diagnosticsMigrations({ headers, signal });
      assert.equal(result.status, 200);
      assert.equal(result.body.applied, ${migrations});
      assert.equal(result.body.pending, 0);
      assert.deepEqual(result.body.warnings, ["SQLITE_SINGLE_NODE_ONLY"]);
    `, origin], host, env);
  } finally {
    timeout.abort();
    processHandle.kill("SIGKILL");
    await stopped;
  }
}

async function main() {
  selfTest();
  if (process.argv[2] === "--self-test" && process.argv.length === 3) {
    console.log(JSON.stringify({ selfTest: true }));
    return;
  }
  const minimumArchives = process.argv[2] === "--minimum-consumer" && process.argv.length === 4
    ? process.argv[3] : undefined;
  assert(process.argv.length === 2 || minimumArchives !== undefined, "Use --self-test, --minimum-consumer DIRECTORY or no arguments");
  const registeredRoot = process.env.RESERBASE_PACKAGE_VERIFICATION_ROOT;
  if (registeredRoot !== undefined) {
    assert(isAbsolute(registeredRoot), "Package verification root must be absolute");
    const details = await lstat(registeredRoot);
    assert(details.isDirectory() && (details.mode & 0o077) === 0,
      "Package verification root must be a private directory");
  }
  const scratch = await mkdtemp(join(registeredRoot ?? tmpdir(), "reserbase-package-verification-"));
  try {
    assert.deepEqual((await readdir(join(root, "packages"), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort(), packages);
    const version = JSON.parse(await readFile(join(root, "packages/core/package.json"), "utf8")).version;
    if (minimumArchives !== undefined) {
      assert.equal(process.version, "v22.24.0");
      const tarballs = {};
      const archives = [];
      for (const name of packages) {
        const filename = `reserbase-${name}-${version}.tgz`;
        const copy = join(scratch, filename);
        await copyFile(join(minimumArchives, filename), copy, constants.COPYFILE_EXCL);
        tarballs[`@reserbase/${name}`] = copy;
        archives.push({ filename, sha256: createHash("sha256").update(await readFile(copy)).digest("hex") });
      }
      const consumer = await runConsumer(scratch, tarballs);
      console.log(`Packed consumer at minimum runtime: ${JSON.stringify({ runtime: process.version, archives, consumer })}`);
      return;
    }
    command("pnpm", ["--recursive", "--filter", "./packages/**", "--workspace-concurrency=1", "build"]);
    const license = await readFile(join(root, "LICENSE"), "utf8");
    const notice = await readFile(join(root, "NOTICE"), "utf8");
    const tarballs = {};
    const archives = [];
    for (const name of packages) {
      const directory = join(root, "packages", name);
      command("pnpm", ["pack", "--pack-destination", scratch], directory);
      const filename = `reserbase-${name}-${version}.tgz`;
      const tarball = join(scratch, filename);
      const entries = command("tar", ["-tzf", tarball]).trim().split("\n");
      assert(entries.every((entry) => entry.startsWith("package/")));
      const contents = (name) => command("tar", ["-xOf", tarball, `package/${name}`]);
      validate(name, JSON.parse(contents("package.json")),
        entries.map((entry) => entry.slice("package/".length)), version);
      assert.equal(contents("LICENSE"), license);
      assert.equal(contents("NOTICE"), notice);
      const verbose = command("tar", ["-tvzf", tarball]).trim().split("\n");
      assert(verbose.every((entry) => entry.startsWith("-")), "Archive must only contain regular files");
      assertNoPrivateKey(command("tar", ["-xOzf", tarball]));
      if (name === "cli") assert.match(contents("dist/bin.js"), /^#!\/usr\/bin\/env node\b/u);
      tarballs[`@reserbase/${name}`] = tarball;
      archives.push({ package: `@reserbase/${name}`, version, filename, files: entries.length,
        sha256: createHash("sha256").update(await readFile(tarball)).digest("hex") });
    }
    const consumer = await runConsumer(scratch, tarballs);
    const bookingDemo = await verifyBookingDemo({ scratch, tarballs, version });
    const retained = process.env.RESERBASE_PACKAGE_ARTIFACTS;
    if (retained !== undefined) {
      assert(isAbsolute(retained), "Release archives must have an absolute destination");
      await mkdir(retained, { mode: 0o700 });
      for (const { filename, sha256 } of archives) {
        const destination = join(retained, filename);
        await copyFile(join(scratch, filename), destination, constants.COPYFILE_EXCL);
        assert.equal(createHash("sha256").update(await readFile(destination)).digest("hex"), sha256);
      }
    }
    console.log(JSON.stringify({ archives, consumer, bookingDemo }));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

main().catch((error) => {
  if (error.stderr) process.stderr.write(error.stderr);
  if (error.stdout) process.stderr.write(error.stdout);
  console.error(error.message);
  process.exitCode = 1;
});
