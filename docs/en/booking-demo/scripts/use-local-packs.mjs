import { readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const [directory] = process.argv.slice(2);
const version = process.env.RESERBASE_VERSION;
if (!directory || !/^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?$/u.test(version ?? "")) {
  throw new Error("Set RESERBASE_VERSION and pass the local Reserbase tarball directory.");
}

const names = [
  "admin", "auth", "caldav", "cli", "core", "next", "notifications",
  "payments", "sdk", "server", "testing", "typeorm",
];
const direct = ["auth", "cli", "core", "next", "sdk", "server", "typeorm"];
const archives = {};
for (const name of names) {
  const file = join(resolve(directory), `reserbase-${name}-${version}.tgz`);
  if (!(await stat(file)).isFile()) throw new Error(`Expected an archive at ${file}`);
  archives[name] = "file:" + file;
}
const manifestPath = new URL("../package.json", import.meta.url);
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
for (const name of direct) manifest.dependencies["@reserbase/" + name] = archives[name];
await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
await writeFile(new URL("../pnpm-workspace.yaml", import.meta.url), [
  "allowBuilds:", "  argon2: true", "  better-sqlite3: true",
  "overrides:", ...names.map((name) => `  "@reserbase/${name}": ${JSON.stringify(archives[name])}`), "",
].join("\n"));
