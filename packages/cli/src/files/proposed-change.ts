import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, link, mkdir, mkdtemp, open, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";

import { zeroContextHunks } from "./line-diff.js";

export interface ProposedChange {
  readonly path: string;
  readonly before: string | undefined;
  readonly after: string;
}

export function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

function assertOwnedDirectory(stats: Stats, path: string, ancestor = false) {
  const uid = process.getuid?.();
  const sharedParent = ancestor && stats.uid === 0 && (stats.mode & 0o1000) !== 0;
  if (!stats.isDirectory() || (uid !== undefined && (
    (stats.uid !== uid && !(ancestor && stats.uid === 0)) || ((stats.mode & 0o022) !== 0 && !sharedParent)
  ))) {
    throw new Error(`Installation requires a privately writable project directory at ${path}.`);
  }
}

export async function assertInstallationRoot(root: string) {
  let directory = root;
  for (;;) {
    assertOwnedDirectory(await lstat(directory), directory, directory !== root);
    const parent = dirname(directory);
    if (parent === directory) return;
    directory = parent;
  }
}

export async function inspect(root: string, path: string) {
  const segments = path.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === ".." || /[\\\x00-\x1f\x7f]/u.test(segment))) {
    throw new Error("Installation path is outside the project.");
  }
  let location = root;
  for (const segment of segments) {
    location = join(location, segment);
    let stats;
    try {
      stats = await lstat(location);
    } catch (error) {
      if (missing(error)) return undefined;
      throw error;
    }
    if (stats.isSymbolicLink()) throw new Error(`Symbolic links are unsupported at ${path}.`);
    if (stats.isDirectory()) assertOwnedDirectory(stats, path);
    else if (location !== join(root, path)) throw new Error(`Expected a directory at ${path}.`);
    if (location === join(root, path)) {
      const uid = process.getuid?.();
      if (stats.isFile() && uid !== undefined && ((stats.mode & 0o022) !== 0 || stats.uid !== uid)) {
        throw new Error(`Installation requires a privately writable file at ${path}.`);
      }
      return stats;
    }
  }
}

export async function readProjectFile(root: string, path: string) {
  const stats = await inspect(root, path);
  if (stats === undefined) return undefined;
  if (!stats.isFile()) throw new Error(`Expected a file at ${path}.`);
  const source = await open(join(root, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await source.stat();
    if (!opened.isFile() || opened.ino !== stats.ino || opened.dev !== stats.dev) {
      throw new Error(`File changed during review at ${path}.`);
    }
    const input = await source.readFile();
    const content = input.toString("utf8");
    if (!Buffer.from(content).equals(input)) throw new Error(`Expected UTF-8 at ${path}.`);
    return content;
  } finally {
    await source.close();
  }
}

export function createProposal(root: string, changes: readonly ProposedChange[], context: unknown) {
  const review = createHash("sha256").update(JSON.stringify([root, context, changes])).digest("hex");
  const diff = changes.map(({ path, before, after }) => (
    `--- ${before === undefined ? "/dev/null" : `a/${path}`}\n+++ b/${path}\n`
    + zeroContextHunks(before, after)
  )).join("");
  return { review, diff, changes };
}

async function createParents(root: string, path: string, created: string[]) {
  const folder = dirname(path);
  if (folder === ".") return;
  let current = "";
  for (const part of folder.split(sep)) {
    current = current === "" ? part : join(current, part);
    const stats = await inspect(root, current);
    if (stats === undefined) {
      await mkdir(join(root, current));
      created.push(join(root, current));
    } else if (!stats.isDirectory()) {
      throw new Error(`Expected a directory at ${current}.`);
    }
  }
}

export async function applyChanges(root: string, changes: readonly ProposedChange[]) {
  const lock = resolve(root, ".reserbase-install.lock");
  await mkdir(lock, { mode: 0o700 });
  const directories: string[] = [];
  const completed: Array<{ change: ProposedChange; staged: string; backup?: string }> = [];
  let preserveLock = false;

  try {
    const stage = await mkdtemp(join(lock, "changes-"));
    for (const [index, change] of changes.entries()) {
      const prior = await inspect(root, change.path);
      if (await readProjectFile(root, change.path) !== change.before) {
        throw new Error(`File changed after review at ${change.path}.`);
      }
      await writeFile(join(stage, String(index)), change.after, {
        mode: prior === undefined ? 0o644 : prior.mode & 0o777,
        flag: "wx",
      });
    }

    for (const [index, change] of changes.entries()) {
      await createParents(root, change.path, directories);
      if (await readProjectFile(root, change.path) !== change.before) {
        throw new Error(`File changed after review at ${change.path}.`);
      }
      const destination = join(root, change.path);
      const staged = join(stage, String(index));
      const backup = change.before === undefined ? undefined : join(stage, `${index}.original`);
      if (backup !== undefined) {
        await rename(destination, backup);
        completed.push({ change, staged, backup });
        if (await readFile(backup, "utf8") !== change.before) {
          throw new Error(`File changed after review at ${change.path}.`);
        }
      }
      // Linking fails if another writer created the destination after validation.
      await link(staged, destination);
      if (backup === undefined) completed.push({ change, staged });
    }
  } catch (error) {
    const failures: unknown[] = [];
    for (const { change, staged, backup } of completed.reverse()) {
      try {
        const destination = join(root, change.path);
        const installed = await inspect(root, change.path);
        const stagedStats = await lstat(staged);
        if (installed?.ino === stagedStats.ino && installed.dev === stagedStats.dev
          && await readProjectFile(root, change.path) === change.after) {
          await rm(destination);
        }
        if (backup !== undefined) await link(backup, destination);
      } catch (failure) {
        failures.push(failure);
      }
    }
    for (const path of directories.reverse()) {
      try {
        await rmdir(path);
      } catch (failure) {
        if (!missing(failure) && (failure as NodeJS.ErrnoException).code !== "ENOTEMPTY") failures.push(failure);
      }
    }
    if (failures.length > 0) {
      preserveLock = true;
      throw new AggregateError([error, ...failures], "Installation rollback requires recovery from .reserbase-install.lock.");
    }
    throw error;
  } finally {
    if (!preserveLock) await rm(lock, { recursive: true, force: true });
  }
}
