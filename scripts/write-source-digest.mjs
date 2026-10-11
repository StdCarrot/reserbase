import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

const packageArgument = process.argv[2];
if (packageArgument === undefined) {
  throw new TypeError("A package directory is required.");
}

const packageDirectory = resolve(packageArgument);
const sourceDirectory = join(packageDirectory, "src");
const repositoryTypeScriptConfiguration = resolve(
  packageDirectory,
  "../../tsconfig.base.json",
);

async function sourceFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...await sourceFiles(path));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(path);
    }
  }
  return files.sort();
}

const hash = createHash("sha256");
const inputs = [
  join(packageDirectory, "package.json"),
  join(packageDirectory, "tsconfig.json"),
  repositoryTypeScriptConfiguration,
  ...await sourceFiles(sourceDirectory),
].sort();
for (const path of inputs) {
  hash.update(relative(packageDirectory, path).replaceAll("\\", "/"));
  hash.update("\0");
  hash.update(await readFile(path));
  hash.update("\0");
}

await writeFile(
  join(packageDirectory, "dist", ".source-digest"),
  `${hash.digest("hex")}\n`,
);
