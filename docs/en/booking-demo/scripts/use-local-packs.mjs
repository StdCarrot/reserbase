import { readFile, realpath, stat, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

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
const demoRoot = await realpath(fileURLToPath(new URL("..", import.meta.url)));
const packagesRoot = await realpath(directory);
const archives = {};
for (const name of names) {
  const file = join(packagesRoot, `reserbase-${name}-${version}.tgz`);
  if (!(await stat(file)).isFile()) throw new Error(`Expected an archive at ${file}`);
  archives[name] = "file:" + relative(demoRoot, file).split(sep).join("/");
}
const manifestPath = new URL("../package.json", import.meta.url);
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
for (const name of direct) manifest.dependencies["@reserbase/" + name] = archives[name];
await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
await writeFile(new URL("../pnpm-workspace.yaml", import.meta.url), [
  "pmOnFail: error",
  "allowBuilds:", "  argon2: true", "  better-sqlite3: false",
  "overrides:", ...names.map((name) => `  "@reserbase/${name}": ${JSON.stringify(archives[name])}`), "",
].join("\n"));
