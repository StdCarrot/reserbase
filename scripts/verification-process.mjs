import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { createConnection } from "node:net";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";

export const VERIFICATION_PROCESS_REGISTRY_ENV =
  "RESERBASE_VERIFICATION_PROCESS_REGISTRY";
export const VERIFICATION_PROCESS_PARENT_ENV =
  "RESERBASE_VERIFICATION_PROCESS_OWNER";
export const VERIFICATION_PROCESS_TOKEN_ENV =
  "RESERBASE_VERIFICATION_PROCESS_TOKEN";
export const VERIFICATION_PROCESS_TREE_ROOT_ENV =
  "RESERBASE_VERIFICATION_PROCESS_TREE_ROOT";
export const VERIFICATION_PROCESS_ANCESTRY_ENV =
  "RESERBASE_VERIFICATION_PROCESS_ANCESTRY";
export const VERIFICATION_PROCESS_SCAN_ARGUMENTS = Object.freeze({
  darwin: Object.freeze([
    "eww", "-ax", "-o", "pid=", "-o", "pgid=", "-o", "lstart=",
    "-o", "command=",
  ]),
  linux: Object.freeze([
    "eww", "-e", "-o", "pid=", "-o", "pgid=", "-o", "lstart=",
    "-o", "command=",
  ]),
});

const DEFAULT_DIAGNOSTIC_TAIL_BYTES = 64 * 1_024;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;
const MINIMUM_EMERGENCY_FORCE_SIGNAL_RESERVE_MS = 150;

class BoundedOutput {
  #omittedBytes = 0;
  #tail = Buffer.alloc(0);

  constructor(limitBytes) {
    this.limitBytes = limitBytes;
  }

  append(chunk) {
    const combined = Buffer.concat([this.#tail, Buffer.from(chunk)]);
    if (combined.length <= this.limitBytes) {
      this.#tail = combined;
      return;
    }
    const omitted = combined.length - this.limitBytes;
    this.#omittedBytes += omitted;
    this.#tail = combined.subarray(omitted);
  }

  value() {
    const tail = this.#tail.toString("utf8");
    return this.#omittedBytes === 0
      ? tail
      : `[diagnostic output truncated: ${this.#omittedBytes} bytes omitted]\n${tail}`;
  }
}

function normalizedEnvironment(environment) {
  return Object.fromEntries(
    Object.entries(environment).filter(([, value]) => value !== undefined),
  );
}

function errorCode(error) {
  return typeof error === "object" && error !== null && "code" in error
    ? error.code
    : undefined;
}

function inspectProcess(pid) {
  try {
    const output = execFileSync(
      "ps",
      ["-o", "pgid=", "-o", "lstart=", "-p", String(pid)],
      { encoding: "utf8" },
    ).trim();
    const match = /^(\d+)\s+(.+)$/u.exec(output);
    if (match?.[1] === undefined || match[2] === undefined) return undefined;
    return Object.freeze({
      processGroupId: Number(match[1]),
      processStartIdentity: match[2].trim(),
    });
  } catch {
    return undefined;
  }
}

function processIdsInGroup(processGroupId) {
  try {
    // Darwin can select a group without scanning unrelated processes.
    const selection = process.platform === "darwin"
      ? ["-g", String(processGroupId)]
      : ["-ax"];
    return execFileSync(
      "ps",
      [...selection, "-o", "pid=", "-o", "pgid=", "-o", "state="],
      { encoding: "utf8" },
    ).split("\n").flatMap((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*$/u.exec(line);
      return match?.[1] !== undefined && Number(match[2]) === processGroupId
        && match[3]?.startsWith("Z") === false
        ? [Number(match[1])]
        : [];
    });
  } catch {
    return undefined;
  }
}

function processHasOwnerToken(pid, ownerToken) {
  try {
    const commandAndEnvironment = execFileSync(
      "ps",
      ["eww", "-p", String(pid), "-o", "command="],
      { encoding: "utf8", maxBuffer: 4 * 1_024 * 1_024 },
    );
    return commandAndEnvironment.split(/\s+/u).includes(
      `${VERIFICATION_PROCESS_TOKEN_ENV}=${ownerToken}`,
    );
  } catch {
    return false;
  }
}

function processGroupHasOwnerToken(processGroupId, ownerToken) {
  return (processIdsInGroup(processGroupId) ?? []).some(
    (pid) => processHasOwnerToken(pid, ownerToken),
  );
}

function processIdentitiesWithOwnerToken(ownerToken) {
  const expectedToken = `${VERIFICATION_PROCESS_TOKEN_ENV}=${ownerToken}`;
  const scanArguments = VERIFICATION_PROCESS_SCAN_ARGUMENTS[process.platform];
  if (scanArguments === undefined) {
    return Object.freeze({
      diagnostics: Object.freeze([
        `Owner-token process scan is unsupported on ${process.platform}`,
      ]),
      identities: Object.freeze([]),
    });
  }
  let processLines;
  try {
    processLines = execFileSync(
      "ps",
      scanArguments,
      { encoding: "utf8", maxBuffer: 32 * 1_024 * 1_024 },
    ).split("\n");
  } catch (error) {
    return Object.freeze({
      diagnostics: Object.freeze([
        `Owner-token process scan failed: ${error instanceof Error ? error.message : String(error)}`,
      ]),
      identities: Object.freeze([]),
    });
  }
  const identities = processLines.flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/u.exec(
      line,
    );
    return match?.[1] !== undefined
      && match[2] !== undefined
      && match[3] !== undefined
      && match[4]?.split(/\s+/u).includes(expectedToken) === true
      ? [{
          pid: Number(match[1]),
          processGroupId: Number(match[2]),
          processStartIdentity: match[3],
        }]
      : [];
  });
  const byProcessGroup = new Map();
  for (const identity of identities) {
    const previous = byProcessGroup.get(identity.processGroupId);
    if (
      previous === undefined
      || identity.pid === identity.processGroupId
      || previous.pid !== previous.processGroupId && identity.pid < previous.pid
    ) {
      byProcessGroup.set(identity.processGroupId, identity);
    }
  }
  return Object.freeze({
    diagnostics: Object.freeze([]),
    identities: Object.freeze([...byProcessGroup.values()]),
  });
}

function processGroupIsAlive(processGroupId) {
  try {
    process.kill(process.platform === "win32" ? processGroupId : -processGroupId, 0);
  } catch (error) {
    if (errorCode(error) === "ESRCH") return false;
    if (errorCode(error) !== "EPERM") throw error;
  }
  if (process.platform !== "win32") {
    const processIds = processIdsInGroup(processGroupId);
    if (processIds !== undefined) return processIds.length > 0;
  }
  return true;
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (errorCode(error) === "ESRCH") return false;
    if (errorCode(error) === "EPERM") return true;
    throw error;
  }
}

function darwinRegisteredGroupStatus(entry) {
  if (!processIsAlive(-entry.processGroupId)) {
    return Object.freeze({ kind: "absent" });
  }
  let output;
  try {
    output = execFileSync(
      "ps",
      [
        "-Eww", "-g", String(entry.processGroupId),
        "-o", "pid=", "-o", "pgid=", "-o", "state=", "-o", "lstart=",
        "-o", "command=",
      ],
      { encoding: "utf8", maxBuffer: 4 * 1_024 * 1_024, stdio: ["ignore", "pipe", "ignore"] },
    );
  } catch {
    return undefined;
  }
  const expectedToken = `${VERIFICATION_PROCESS_TOKEN_ENV}=${entry.ownerToken}`;
  let leader;
  let hasLiveMember = false;
  let hasOwnerToken = false;
  for (const line of output.trim().split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/u.exec(line);
    if (match === null || Number(match[2]) !== entry.processGroupId) {
      return undefined;
    }
    if (Number(match[1]) === entry.pid) leader = match[4];
    if (match[3].startsWith("Z")) continue;
    hasLiveMember = true;
    hasOwnerToken ||= match[5].split(/\s+/u).includes(expectedToken);
  }
  if (!hasLiveMember) return Object.freeze({ kind: "absent" });

  // A live PID missing from the group may have been reused outside it.
  if (leader === undefined && processIsAlive(entry.pid)) return undefined;
  const identityMatches = leader === undefined || leader === entry.processStartIdentity;
  if (identityMatches && hasOwnerToken) return Object.freeze({ kind: "live" });
  if (!processGroupIsAlive(entry.processGroupId)) {
    return Object.freeze({ kind: "absent" });
  }
  return Object.freeze({
    diagnostic: `PID ${entry.pid} / PGID ${entry.processGroupId} `
      + (identityMatches
        ? "has no live member with the registered owner token"
        : "no longer matches registered start identity"),
    kind: "mismatch",
  });
}

function matchingLiveEntry(entry, groupHasOwnerToken = processGroupHasOwnerToken) {
  if (process.platform === "darwin" && groupHasOwnerToken === processGroupHasOwnerToken) {
    const status = darwinRegisteredGroupStatus(entry);
    if (status !== undefined) return status;
  }
  if (!processGroupIsAlive(entry.processGroupId)) {
    return Object.freeze({ kind: "absent" });
  }
  const identity = inspectProcess(entry.pid);
  if (
    identity === undefined
    && process.platform !== "win32"
    && !processIsAlive(entry.pid)
  ) {
    const hasOwnerToken = groupHasOwnerToken(entry.processGroupId, entry.ownerToken);
    if (!hasOwnerToken && !processGroupIsAlive(entry.processGroupId)) {
      return Object.freeze({ kind: "absent" });
    }
    return hasOwnerToken
      ? Object.freeze({ kind: "live" })
      : Object.freeze({
          diagnostic: `PID ${entry.pid} / PGID ${entry.processGroupId} has no live member with the registered owner token`,
          kind: "mismatch",
        });
  }
  if (
    identity === undefined
    || identity.processGroupId !== entry.processGroupId
    || identity.processStartIdentity !== entry.processStartIdentity
  ) {
    if (!processGroupIsAlive(entry.processGroupId)) return Object.freeze({ kind: "absent" });
    return Object.freeze({
      diagnostic: `PID ${entry.pid} / PGID ${entry.processGroupId} no longer matches registered start identity`,
      kind: "mismatch",
    });
  }
  if (!groupHasOwnerToken(entry.processGroupId, entry.ownerToken)) {
    if (!processGroupIsAlive(entry.processGroupId)) return Object.freeze({ kind: "absent" });
    return Object.freeze({
      diagnostic: `PID ${entry.pid} / PGID ${entry.processGroupId} has no live member with the registered owner token`,
      kind: "mismatch",
    });
  }
  return Object.freeze({ kind: "live" });
}

function matchingNewProcessGroup(
  pid,
  processGroupId,
  ownerToken,
  groupHasOwnerToken = processGroupHasOwnerToken,
) {
  if (!processGroupIsAlive(processGroupId)) {
    return Object.freeze({ kind: "absent" });
  }
  if (!groupHasOwnerToken(processGroupId, ownerToken)) {
    if (!processGroupIsAlive(processGroupId)) return Object.freeze({ kind: "absent" });
    return Object.freeze({
      diagnostic: `PID ${pid} / PGID ${processGroupId} has no live member with the just-created owner token`,
      kind: "mismatch",
    });
  }
  return Object.freeze({ kind: "live" });
}

function entriesFromStartingReservation(reservation, scan) {
  const identities = new Map();
  if (
    reservation.pid !== undefined
    && reservation.processGroupId !== undefined
    && reservation.processStartIdentity !== undefined
  ) {
    identities.set(reservation.processGroupId, {
      pid: reservation.pid,
      processGroupId: reservation.processGroupId,
      processStartIdentity: reservation.processStartIdentity,
    });
  }
  for (const identity of scan.identities) {
    if (!identities.has(identity.processGroupId)) {
      identities.set(identity.processGroupId, identity);
    }
  }
  return Object.freeze([...identities.values()].map((identity) => Object.freeze({
    ...reservation,
    ...identity,
  })));
}

function registrarReservationStatus(reservation) {
  if (!processIsAlive(reservation.registrarPid)) {
    return Object.freeze({ kind: "absent" });
  }
  const identity = inspectProcess(reservation.registrarPid);
  if (identity === undefined) {
    return Object.freeze({
      diagnostic: `Starting-reservation registrar PID ${reservation.registrarPid} could not be identity-inspected`,
      kind: "unknown",
    });
  }
  return identity.processStartIdentity === reservation.registrarProcessStartIdentity
    ? Object.freeze({ kind: "live" })
    : Object.freeze({ kind: "absent" });
}

function signalProcessGroup(processGroupId, signal) {
  try {
    process.kill(
      process.platform === "win32" ? processGroupId : -processGroupId,
      signal,
    );
    return true;
  } catch (error) {
    if (errorCode(error) !== "ESRCH" && errorCode(error) !== "EPERM") {
      throw error;
    }
    return false;
  }
}

function delay(milliseconds, signal) {
  return new Promise((resolveDelay, rejectDelay) => {
    if (signal?.aborted === true) {
      rejectDelay(signal.reason);
      return;
    }
    const abort = () => {
      clearTimeout(timeout);
      rejectDelay(signal.reason);
    };
    const timeout = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolveDelay();
    }, milliseconds);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

function safeTemporaryPath(path) {
  const absolutePath = resolve(path);
  if (!isAbsolute(path) || dirname(absolutePath) === absolutePath) {
    throw new TypeError("Verification temporary paths must be absolute non-root paths");
  }
  return absolutePath;
}

async function canonicalPathWithMissingTail(path) {
  let existingAncestor = resolve(path);
  const missingNames = [];
  while (true) {
    try {
      return resolve(await realpath(existingAncestor), ...missingNames.reverse());
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
      const parent = dirname(existingAncestor);
      if (parent === existingAncestor) throw error;
      missingNames.push(basename(existingAncestor));
      existingAncestor = parent;
    }
  }
}

function pathContains(parent, child) {
  const descendant = relative(parent, child);
  return descendant === ""
    || (
      descendant !== ".."
      && !descendant.startsWith(`..${sep}`)
      && !isAbsolute(descendant)
    );
}

async function removeOwnedPath(path, retainedDescription) {
  const absolutePath = safeTemporaryPath(path);
  let containsTemporaryRoot;
  try {
    containsTemporaryRoot = pathContains(
      await canonicalPathWithMissingTail(absolutePath),
      await canonicalPathWithMissingTail(tmpdir()),
    );
  } catch (error) {
    throw new Error(
      `${retainedDescription} retained at ${absolutePath} because process temporary-root containment could not be checked: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (containsTemporaryRoot) {
    throw new Error(
      `${retainedDescription} retained at ${absolutePath} because it contains the process temporary root`,
    );
  }
  await rm(absolutePath, { force: true, recursive: true });
}

function listenerEndpoint(descriptor) {
  let url;
  try {
    url = new URL(descriptor);
  } catch {
    throw new TypeError(
      `Verification listener descriptor must be an explicit loopback HTTP(S) origin: ${descriptor}`,
    );
  }
  const host = url.hostname === "[::1]" ? "::1" : url.hostname;
  const port = Number(url.port);
  if (
    !["http:", "https:"].includes(url.protocol)
    || !["127.0.0.1", "localhost", "::1"].includes(host)
    || url.port === ""
    || !Number.isInteger(port)
    || port < 1
    || port > 65_535
    || url.username !== ""
    || url.password !== ""
    || url.pathname !== "/"
    || url.search !== ""
    || url.hash !== ""
  ) {
    throw new TypeError(
      `Verification listener descriptor must be an explicit loopback HTTP(S) origin: ${descriptor}`,
    );
  }
  return Object.freeze({ descriptor, host, port });
}

function validatedRegistryEntry(value, name) {
  if (
    typeof value !== "object"
    || value === null
    || typeof value.command !== "string"
    || typeof value.cwd !== "string"
    || typeof value.id !== "string"
    || `${value.id}.json` !== name
    || !Array.isArray(value.listeners)
    || !value.listeners.every((listener) => typeof listener === "string")
    || !(value.parentId === null || typeof value.parentId === "string")
    || !Array.isArray(value.ownerPath)
    || !value.ownerPath.every((id) => typeof id === "string" && id.length > 0)
    || new Set(value.ownerPath).size !== value.ownerPath.length
    || !Number.isSafeInteger(value.pid)
    || value.pid < 1
    || !Number.isSafeInteger(value.processGroupId)
    || value.processGroupId < 1
    || typeof value.processStartIdentity !== "string"
    || typeof value.ownerToken !== "string"
    || value.ownerToken.length < 1
    || !Number.isFinite(value.registeredAt)
    || !Array.isArray(value.temporaryPaths)
    || !value.temporaryPaths.every((path) => typeof path === "string")
    || typeof value.treeRootId !== "string"
    || value.treeRootId.length < 1
    || value.ownerPath[0] !== value.treeRootId
    || value.ownerPath.at(-1) !== value.id
    || (value.parentId === null
      ? value.ownerPath.length !== 1
      : value.ownerPath.at(-2) !== value.parentId)
  ) {
    throw new TypeError("entry shape is invalid");
  }
  value.listeners.forEach(listenerEndpoint);
  value.temporaryPaths.forEach(safeTemporaryPath);
  return value;
}

async function writeRegistryEntry(directory, entry) {
  await mkdir(directory, { recursive: true });
  const pendingPath = join(directory, `.${entry.id}.${process.pid}.tmp`);
  await writeFile(pendingPath, JSON.stringify(entry), { flag: "wx" });
  await rename(pendingPath, join(directory, `${entry.id}.json`));
}

function closingMarkerPath(directory, rootId) {
  return join(directory, `.closing-${rootId}`);
}

function startingMarkerPath(directory, entryId) {
  return join(directory, `.starting-${entryId}`);
}

function validatedStartingReservation(value, name) {
  const entryId = /^\.starting-(.+)$/u.exec(name)?.[1];
  const hasIdentity = value?.pid !== undefined
    || value?.processGroupId !== undefined
    || value?.processStartIdentity !== undefined;
  if (
    typeof value !== "object"
    || value === null
    || entryId === undefined
    || value.id !== entryId
    || typeof value.command !== "string"
    || typeof value.cwd !== "string"
    || !Array.isArray(value.listeners)
    || !value.listeners.every((listener) => typeof listener === "string")
    || !Array.isArray(value.ownerPath)
    || !value.ownerPath.every((id) => typeof id === "string" && id.length > 0)
    || new Set(value.ownerPath).size !== value.ownerPath.length
    || value.ownerPath.at(-1) !== value.id
    || !(value.parentId === null || typeof value.parentId === "string")
    || (value.parentId === null
      ? value.ownerPath.length !== 1
      : value.ownerPath.at(-2) !== value.parentId)
    || typeof value.ownerToken !== "string"
    || value.ownerToken.length < 1
    || !Number.isFinite(value.registeredAt)
    || !Number.isSafeInteger(value.registrarPid)
    || value.registrarPid < 1
    || typeof value.registrarProcessStartIdentity !== "string"
    || !Array.isArray(value.temporaryPaths)
    || !value.temporaryPaths.every((path) => typeof path === "string")
    || typeof value.treeRootId !== "string"
    || value.treeRootId.length < 1
    || value.ownerPath[0] !== value.treeRootId
    || (hasIdentity && (
      !Number.isSafeInteger(value.pid)
      || value.pid < 1
      || !Number.isSafeInteger(value.processGroupId)
      || value.processGroupId < 1
      || typeof value.processStartIdentity !== "string"
    ))
  ) {
    throw new TypeError("starting reservation shape is invalid");
  }
  value.listeners.forEach(listenerEndpoint);
  value.temporaryPaths.forEach(safeTemporaryPath);
  return value;
}

async function writeStartingReservation(directory, reservation) {
  const pendingPath = join(
    directory,
    `.starting-${reservation.id}.${process.pid}.${randomUUID()}.tmp`,
  );
  await writeFile(pendingPath, JSON.stringify(reservation), { flag: "wx" });
  await rename(pendingPath, startingMarkerPath(directory, reservation.id));
}

async function registryNames(directory) {
  try {
    return await readdir(directory);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  }
}

async function readStartingReservations(directory) {
  const diagnostics = [];
  const reservations = [];
  const names = (await registryNames(directory)).filter(
    (name) => name.startsWith(".starting-") && !name.endsWith(".tmp"),
  );
  for (const name of names) {
    try {
      reservations.push(validatedStartingReservation(
        JSON.parse(await readFile(join(directory, name), "utf8")),
        name,
      ));
    } catch (error) {
      diagnostics.push(
        `${name}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return { diagnostics, reservations };
}

async function hasStartingDescendant(directory, rootId) {
  const names = (await registryNames(directory)).filter(
    (name) => name.startsWith(".starting-"),
  );
  for (const name of names) {
    try {
      const value = JSON.parse(await readFile(join(directory, name), "utf8"));
      if (Array.isArray(value.ownerPath) && value.ownerPath.includes(rootId)) {
        return true;
      }
    } catch {
      return true;
    }
  }
  return false;
}

function entryDescendsFrom(entryId, rootId, entries) {
  const requestedEntry = entries.find((entry) => entry.id === entryId);
  if (requestedEntry?.ownerPath?.includes(rootId) === true) return true;
  const entriesById = new Map(entries.map((entry) => [entry.id, entry]));
  const visited = new Set();
  let currentId = entryId;
  while (currentId !== null && !visited.has(currentId)) {
    if (currentId === rootId) return true;
    visited.add(currentId);
    currentId = entriesById.get(currentId)?.parentId ?? null;
  }
  return false;
}

async function readRegistry(directory) {
  const diagnostics = [];
  let names;
  try {
    names = await readdir(directory);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return { diagnostics, entries: [] };
    }
    throw error;
  }
  const entries = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      entries.push(validatedRegistryEntry(
        JSON.parse(await readFile(join(directory, name), "utf8")),
        name,
      ));
    } catch (error) {
      diagnostics.push(
        `${name}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return { diagnostics, entries };
}

export function orderVerificationProcessEntriesForCleanup(rootEntry, entries) {
  const descendantIds = new Set([rootEntry.id]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of entries) {
      if (
        (entry.ownerPath?.includes(rootEntry.id) === true
          || (entry.parentId !== null && descendantIds.has(entry.parentId)))
        && !descendantIds.has(entry.id)
      ) {
        descendantIds.add(entry.id);
        changed = true;
      }
    }
  }
  const selected = entries.filter((entry) => descendantIds.has(entry.id));
  if (!selected.some((entry) => entry.id === rootEntry.id)) {
    selected.push(rootEntry);
  }
  const entriesById = new Map(selected.map((entry) => [entry.id, entry]));
  const depths = new Map();
  const depth = (entry, visiting = new Set()) => {
    if (depths.has(entry.id)) return depths.get(entry.id);
    const rootIndex = entry.ownerPath?.indexOf(rootEntry.id) ?? -1;
    if (rootIndex >= 0) {
      const value = entry.ownerPath.length - rootIndex - 1;
      depths.set(entry.id, value);
      return value;
    }
    if (
      entry.id === rootEntry.id
      || entry.parentId === null
      || visiting.has(entry.id)
    ) {
      depths.set(entry.id, 0);
      return 0;
    }
    const parent = entriesById.get(entry.parentId);
    if (parent === undefined) {
      depths.set(entry.id, 0);
      return 0;
    }
    visiting.add(entry.id);
    const value = depth(parent, visiting) + 1;
    visiting.delete(entry.id);
    depths.set(entry.id, value);
    return value;
  };
  return selected.sort((left, right) => (
    depth(right) - depth(left)
    || right.registeredAt - left.registeredAt
    || left.id.localeCompare(right.id)
  ));
}

async function readRegistryTreeState(
  directory, rootEntry, dependencies, discoveredStartingGroups,
) {
  const [registry, starting] = await Promise.all([
    readRegistry(directory),
    readStartingReservations(directory),
  ]);
  const scanOwnerToken = dependencies.processIdentitiesWithOwnerToken
    ?? processIdentitiesWithOwnerToken;
  const startingScans = new Map(starting.reservations.map((reservation) => {
    // Discover additional groups after the recorded root has stopped; final
    // absence proof still scans every process carrying its owner token.
    const recordedRootIsLive = reservation.id === rootEntry.id
      && reservation.ownerToken === rootEntry.ownerToken
      && reservation.pid === rootEntry.pid
      && reservation.processGroupId === rootEntry.processGroupId
      && reservation.processStartIdentity === rootEntry.processStartIdentity
      && processGroupIsAlive(rootEntry.processGroupId);
    const discovered = discoveredStartingGroups?.get(reservation.id);
    discoveredStartingGroups?.delete(reservation.id);
    const scan = discovered ?? (recordedRootIsLive
      ? { diagnostics: [], identities: [] }
      : scanOwnerToken(reservation.ownerToken));
    return [reservation.id, scan];
  }));
  const startingEntries = new Map(starting.reservations.map((reservation) => [
    reservation.id,
    entriesFromStartingReservation(
      reservation,
      startingScans.get(reservation.id),
    ),
  ]));
  const registryIdentityKeys = new Set(
    registry.entries.map(registeredEntryIdentityKey),
  );
  const combinedEntries = [
    ...registry.entries,
    ...[...startingEntries.values()].flat().filter(
      (entry) => !registryIdentityKeys.has(registeredEntryIdentityKey(entry)),
    ),
  ];
  const entries = orderVerificationProcessEntriesForCleanup(
    rootEntry,
    combinedEntries,
  );
  return {
    diagnostics: [
      ...registry.diagnostics,
      ...starting.diagnostics,
      ...[...startingScans.values()].flatMap((scan) => scan.diagnostics),
    ],
    entries,
    registeredEntries: entries.filter((entry) => (
      entry.id === rootEntry.id
      || registry.entries.some(({ id }) => id === entry.id)
      || startingEntries.has(entry.id)
    )),
    registry,
    starting,
    startingEntries,
    startingScans,
    uncertainStartingReservationIds: new Set(starting.reservations.flatMap(
      (reservation) => startingScans.get(reservation.id).diagnostics.length > 0
        ? [reservation.id]
        : [],
    )),
  };
}

function cleanupBudget(shutdownTimeoutMs, description) {
  const timeoutMs = Math.max(1_000, shutdownTimeoutMs * 4);
  const controller = new AbortController();
  const deadline = Date.now() + timeoutMs;
  const timeout = setTimeout(() => {
    controller.abort(new Error(`${description} exceeded its deadline`));
  }, timeoutMs);
  timeout.unref();
  return Object.freeze({
    deadline,
    dispose() {
      clearTimeout(timeout);
    },
    signal: controller.signal,
    timeoutMs,
  });
}

function cleanupPhase(totalBudget, deadline, description) {
  const controller = new AbortController();
  const abortFromTotal = () => controller.abort(totalBudget.signal.reason);
  totalBudget.signal.addEventListener("abort", abortFromTotal, { once: true });
  const timeout = setTimeout(() => {
    controller.abort(new Error(`${description} exceeded its phase deadline`));
  }, remainingTime(deadline));
  timeout.unref();
  if (totalBudget.signal.aborted) abortFromTotal();
  return Object.freeze({
    deadline,
    dispose() {
      // Wall-clock expiry can precede the pending timer callback.
      if (remainingTime(deadline) === 0 && !controller.signal.aborted) {
        controller.abort(new Error(`${description} exceeded its phase deadline`));
      }
      clearTimeout(timeout);
      totalBudget.signal.removeEventListener("abort", abortFromTotal);
    },
    signal: controller.signal,
  });
}

function remainingTime(deadline) {
  return Math.max(0, deadline - Date.now());
}

function cleanupSliceDeadline(deadline, remainingPhaseCount) {
  const available = remainingTime(deadline);
  if (available === 0) return deadline;
  return Math.min(
    deadline,
    Date.now() + Math.max(1, Math.floor(available / remainingPhaseCount)),
  );
}

function emergencyForceSignalDeadline(deadline) {
  const available = remainingTime(deadline);
  const reserved = Math.min(
    available,
    Math.max(
      MINIMUM_EMERGENCY_FORCE_SIGNAL_RESERVE_MS,
      Math.ceil(available * 2 / 3),
    ),
  );
  return deadline - reserved;
}

async function listenerRefused(endpoint, deadline, signal) {
  return new Promise((resolveProbe) => {
    let settled = false;
    const socket = createConnection({ host: endpoint.host, port: endpoint.port });
    const settle = (refused) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      socket.destroy();
      resolveProbe(refused);
    };
    const abort = () => settle(false);
    const timeout = setTimeout(
      () => settle(false),
      Math.max(1, Math.min(100, remainingTime(deadline))),
    );
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    socket.once("connect", () => settle(false));
    socket.once("error", (error) => settle(errorCode(error) === "ECONNREFUSED"));
  });
}

async function waitForListenersToRefuse(entry, deadline, signal) {
  let pending = entry.listeners.map(listenerEndpoint);
  while (pending.length > 0 && remainingTime(deadline) > 0 && !signal.aborted) {
    const probes = await Promise.all(pending.map(async (endpoint) => ({
      endpoint,
      refused: await listenerRefused(endpoint, deadline, signal),
    })));
    pending = probes.filter(({ refused }) => !refused).map(({ endpoint }) => endpoint);
    if (pending.length === 0) return [];
    if (remainingTime(deadline) === 0 || signal.aborted) break;
    await delay(Math.min(20, remainingTime(deadline)), signal).catch(() => undefined);
  }
  return pending.map((endpoint) => (
    `Registered listener remained occupied instead of refusing connections: ${endpoint.descriptor}`
  ));
}

async function waitForGroupsToExit(
  entries,
  deadline,
  signal,
  maximumWaitMs,
) {
  const processGroupIds = [...new Set(entries.map((entry) => entry.processGroupId))];
  const groupsExited = () => processGroupIds.every(
    (processGroupId) => !processGroupIsAlive(processGroupId),
  );
  const waitDeadline = Math.min(deadline, Date.now() + maximumWaitMs);
  while (Date.now() < waitDeadline && !signal.aborted) {
    if (groupsExited()) return true;
    await delay(
      Math.min(20, Math.max(1, waitDeadline - Date.now())),
      signal,
    ).catch(() => undefined);
  }
  return groupsExited();
}

async function removeEntry(directory, entry) {
  try {
    await unlink(join(directory, `${entry.id}.json`));
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

async function removeEntryArtifacts(directory, entry) {
  const names = await registryNames(directory);
  await Promise.all(names.filter((name) => (
    name === `${entry.id}.json` || name.startsWith(`.${entry.id}.`)
  )).map(async (name) => {
    await unlink(join(directory, name)).catch((error) => {
      if (errorCode(error) !== "ENOENT") throw error;
    });
  }));
}

async function cleanupStartingReservations(
  directory,
  rootEntry,
  state,
  dependencies,
  deadline,
  signal,
  diagnostics,
  protectedStartingReservationIds,
  removeEvidence = true,
  discoveredStartingGroups,
) {
  if (!removeEvidence) return;
  const scanOwnerToken = dependencies.processIdentitiesWithOwnerToken
    ?? processIdentitiesWithOwnerToken;
  for (const reservation of state.starting.reservations) {
    if (!reservation.ownerPath.includes(rootEntry.id)) {
      continue;
    }
    if (protectedStartingReservationIds.has(reservation.id)) continue;
    const recordedEntries = entriesFromStartingReservation(
      reservation,
      { diagnostics: [], identities: [] },
    );
    const recordedStatus = recordedEntries[0] === undefined
      ? { kind: "absent" }
      : matchingLiveEntry(
          recordedEntries[0],
          dependencies.processGroupHasOwnerToken,
        );
    if (recordedStatus.kind !== "absent") continue;
    if (recordedEntries.length === 0) {
      const registrarStatus = registrarReservationStatus(reservation);
      if (registrarStatus.kind === "unknown") {
        diagnostics.push(registrarStatus.diagnostic);
        protectedStartingReservationIds.add(reservation.id);
        continue;
      }
      if (registrarStatus.kind === "live") continue;
    }
    const absenceScan = scanOwnerToken(reservation.ownerToken);
    diagnostics.push(...absenceScan.diagnostics);
    if (absenceScan.diagnostics.length === 0 && absenceScan.identities.length > 0) {
      discoveredStartingGroups?.set(reservation.id, absenceScan);
    }
    if (absenceScan.diagnostics.length > 0) {
      protectedStartingReservationIds.add(reservation.id);
    }
    if (
      absenceScan.diagnostics.length > 0
      || absenceScan.identities.length > 0
    ) {
      continue;
    }
    const listenerDiagnostics = await waitForListenersToRefuse(
      {
        ...reservation,
        pid: reservation.registrarPid,
        processGroupId: reservation.registrarPid,
        processStartIdentity: reservation.registrarProcessStartIdentity,
      },
      deadline,
      signal,
    );
    if (listenerDiagnostics.length > 0) {
      diagnostics.push(...listenerDiagnostics);
      continue;
    }
    let temporaryPathFailed = false;
    for (const path of reservation.temporaryPaths) {
      try {
        await removeOwnedPath(path, "Temporary path");
      } catch (error) {
        temporaryPathFailed = true;
        diagnostics.push(
          `Temporary path cleanup failed for ${path}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (!temporaryPathFailed) {
      await unlink(join(directory, `${reservation.id}.json`)).catch((error) => {
        if (errorCode(error) !== "ENOENT") throw error;
      });
      await unlink(startingMarkerPath(directory, reservation.id)).catch((error) => {
        if (errorCode(error) !== "ENOENT") throw error;
      });
    }
  }
}

function signalRegisteredGroups(
  entries,
  processSignal,
  dependencies,
  diagnostics,
  deadline,
  abortSignal,
  refusedPrefix = "",
  attemptedSignals,
) {
  const signalled = new Set();
  const refused = new Set();
  for (const entry of entries) {
    if (remainingTime(deadline) === 0 || abortSignal.aborted) break;
    if (signalled.has(entry.processGroupId)) continue;
    const attemptKey = [
      processSignal,
      entry.pid,
      entry.processGroupId,
      entry.processStartIdentity,
      entry.ownerToken,
    ].join("\0");
    if (attemptedSignals?.has(attemptKey) === true) {
      signalled.add(entry.processGroupId);
      continue;
    }
    const status = matchingLiveEntry(
      entry,
      dependencies.processGroupHasOwnerToken,
    );
    if (status.kind === "mismatch") {
      diagnostics.push(`${refusedPrefix}${status.diagnostic}`);
      refused.add(entry.processGroupId);
    } else if (status.kind === "live") {
      if (signalProcessGroup(entry.processGroupId, processSignal)) {
        attemptedSignals?.add(attemptKey);
      }
      signalled.add(entry.processGroupId);
    } else {
      signalled.add(entry.processGroupId);
    }
  }
  return refused;
}

function registeredEntryIdentityKey(entry) {
  return [
    entry.pid,
    entry.processGroupId,
    entry.processStartIdentity,
    entry.ownerToken,
  ].join("\0");
}

async function terminateRegistryTree(
  directory,
  rootEntry,
  shutdownTimeoutMs,
  dependencies,
  budget,
  protectedStartingReservationIds,
  attemptedSignals,
  quarantinedEntries,
  discoveredStartingGroups,
) {
  const diagnostics = [];
  let stableEmptyScans = 0;
  // Reuse positive discovery for signalling only; removal requires a fresh scan.
  await writeFile(closingMarkerPath(directory, rootEntry.id), "closing", {
    flag: "wx",
  }).catch((error) => {
    if (errorCode(error) !== "EEXIST") throw error;
  });
  await dependencies.afterClosingMarker?.(budget.signal);
  if (budget.signal.aborted) throw budget.signal.reason;
  while (stableEmptyScans < 2) {
    const state = await readRegistryTreeState(
      directory, rootEntry, dependencies, discoveredStartingGroups,
    );
    diagnostics.push(...state.diagnostics);
    for (const id of state.uncertainStartingReservationIds) {
      protectedStartingReservationIds.add(id);
    }
    const { entries, registeredEntries } = state;
    const signalableEntries = entries.filter(
      (entry) => !quarantinedEntries.has(registeredEntryIdentityKey(entry)),
    );
    const termRefused = signalRegisteredGroups(
      signalableEntries,
      "SIGTERM",
      dependencies,
      diagnostics,
      budget.deadline,
      budget.signal,
      "",
      attemptedSignals,
    );
    await waitForGroupsToExit(
      signalableEntries,
      budget.deadline,
      budget.signal,
      shutdownTimeoutMs,
    );
    const killEntries = signalableEntries.filter(
      (entry) => !termRefused.has(entry.processGroupId),
    );
    const killRefused = signalRegisteredGroups(
      killEntries,
      "SIGKILL",
      dependencies,
      diagnostics,
      budget.deadline,
      budget.signal,
      "",
      attemptedSignals,
    );
    const groupsExited = await waitForGroupsToExit(
      killEntries,
      budget.deadline,
      budget.signal,
      shutdownTimeoutMs,
    );
    if (!groupsExited && budget.signal.aborted) throw budget.signal.reason;

    const refusedProcessGroupIds = new Set([...termRefused, ...killRefused]);
    for (const entry of signalableEntries) {
      if (
        refusedProcessGroupIds.has(entry.processGroupId)
        && processGroupIsAlive(entry.processGroupId)
      ) {
        protectedStartingReservationIds.add(entry.id);
        quarantinedEntries.add(registeredEntryIdentityKey(entry));
      }
    }

    const groupLiveness = new Map([...new Set(registeredEntries.map(
      (entry) => entry.processGroupId,
    ))].map((processGroupId) => [
      processGroupId,
      processGroupIsAlive(processGroupId),
    ]));
    const listenerResults = await Promise.all(registeredEntries.map(
      async (entry) => groupLiveness.get(entry.processGroupId) === true
        ? []
        : waitForListenersToRefuse(entry, budget.deadline, budget.signal),
    ));
    for (const [index, entry] of registeredEntries.entries()) {
      if (groupLiveness.get(entry.processGroupId) === true) {
        diagnostics.push(
          `PID ${entry.pid} / PGID ${entry.processGroupId} remained alive after forced shutdown`,
        );
        continue;
      }
      const listenerDiagnostics = listenerResults[index] ?? [];
      if (listenerDiagnostics.length > 0) {
        diagnostics.push(...listenerDiagnostics);
        continue;
      }
      if (protectedStartingReservationIds.has(entry.id)) continue;
      if (state.startingEntries.has(entry.id)) continue;
      let temporaryPathFailed = false;
      for (const path of entry.temporaryPaths ?? []) {
        try {
          await removeOwnedPath(path, "Temporary path");
        } catch (error) {
          temporaryPathFailed = true;
          diagnostics.push(
            `Temporary path cleanup failed for ${path}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      if (!temporaryPathFailed) {
        await removeEntry(directory, entry);
      }
    }
    await cleanupStartingReservations(
      directory,
      rootEntry,
      state,
      dependencies,
      budget.deadline,
      budget.signal,
      diagnostics,
      protectedStartingReservationIds,
      true,
      discoveredStartingGroups,
    );
    const hasStartingProcess = await hasStartingDescendant(
      directory,
      rootEntry.id,
    );
    const remaining = await readRegistry(directory);
    const hasRegisteredDescendant = remaining.entries.some(
      (entry) => entryDescendsFrom(entry.id, rootEntry.id, remaining.entries),
    );
    stableEmptyScans = !hasStartingProcess && !hasRegisteredDescendant
      ? stableEmptyScans + 1
      : 0;
    if (stableEmptyScans < 2) {
      if (remainingTime(budget.deadline) === 0 || budget.signal.aborted) {
        diagnostics.push(
          "Verification process registry did not drain before its closing deadline",
        );
        break;
      }
      await new Promise((resolveImmediate) => setImmediate(resolveImmediate));
    }
  }
  const uniqueDiagnostics = Object.freeze([...new Set(diagnostics)]);
  return uniqueDiagnostics;
}

function registeredEntriesFingerprint(entries) {
  return JSON.stringify([...entries].sort((left, right) => (
    left.id.localeCompare(right.id)
  )).map((entry) => ({
    id: entry.id,
    listeners: entry.listeners,
    ownerPath: entry.ownerPath,
    ownerToken: entry.ownerToken,
    parentId: entry.parentId,
    pid: entry.pid,
    processGroupId: entry.processGroupId,
    processStartIdentity: entry.processStartIdentity,
    registeredAt: entry.registeredAt,
    temporaryPaths: entry.temporaryPaths,
  })));
}

function registryTreeStateFingerprint(state) {
  return JSON.stringify({
    diagnostics: [...state.diagnostics].sort(),
    registeredEntries: registeredEntriesFingerprint(state.registeredEntries),
    startingReservations: [...state.starting.reservations].sort(
      (left, right) => left.id.localeCompare(right.id),
    ),
  });
}

async function emergencyDrainRegistryTree(
  directory,
  rootEntry,
  shutdownTimeoutMs,
  dependencies,
  budget,
  protectedStartingReservationIds,
  attemptedSignals,
  quarantinedEntries,
) {
  const diagnostics = [];
  const stalledEvidenceDeadline = Date.now() + Math.floor(
    remainingTime(budget.deadline) / 2,
  );
  let previousFingerprint;
  let stableQuiescentScans = 0;
  let stoppedAfterUnchangedEvidence = false;
  while (stableQuiescentScans < 2) {
    if (remainingTime(budget.deadline) === 0 || budget.signal.aborted) break;
    const forceSignalDeadline = emergencyForceSignalDeadline(budget.deadline);
    const state = await readRegistryTreeState(directory, rootEntry, dependencies);
    diagnostics.push(...state.diagnostics);
    for (const id of state.uncertainStartingReservationIds) {
      protectedStartingReservationIds.add(id);
    }
    const { entries, registeredEntries } = state;
    const signalableEntries = entries.filter(
      (entry) => !quarantinedEntries.has(registeredEntryIdentityKey(entry)),
    );
    let terminalBlockerFound = state.registry.diagnostics.length > 0
      || state.starting.diagnostics.length > 0
      || signalableEntries.length < entries.length
      || state.starting.reservations.some(
        (reservation) => protectedStartingReservationIds.has(reservation.id),
      );
    let transientBlockerFound = state.starting.reservations.some(
      (reservation) => !protectedStartingReservationIds.has(reservation.id),
    );
    const scannedFingerprint = registryTreeStateFingerprint(state);
    const termRefused = signalRegisteredGroups(
      signalableEntries,
      "SIGTERM",
      dependencies,
      diagnostics,
      budget.deadline,
      budget.signal,
      "Refused SIGTERM before ownership revalidation: ",
      attemptedSignals,
    );
    if (remainingTime(forceSignalDeadline) > 0) {
      await waitForGroupsToExit(
        signalableEntries,
        forceSignalDeadline,
        budget.signal,
        shutdownTimeoutMs,
      );
    }
    const killEntries = signalableEntries.filter(
      (entry) => !termRefused.has(entry.processGroupId),
    );
    const killRefused = signalRegisteredGroups(
      killEntries,
      "SIGKILL",
      dependencies,
      diagnostics,
      budget.deadline,
      budget.signal,
      "Refused SIGKILL before ownership revalidation: ",
      attemptedSignals,
    );
    const killWaitDeadline = cleanupSliceDeadline(budget.deadline, 2);
    await waitForGroupsToExit(
      killEntries,
      killWaitDeadline,
      budget.signal,
      shutdownTimeoutMs,
    );
    const groupLiveness = new Map([...new Set(entries.map(
      (entry) => entry.processGroupId,
    ))].map((processGroupId) => [
      processGroupId,
      processGroupIsAlive(processGroupId),
    ]));
    const refusedProcessGroupIds = new Set([...termRefused, ...killRefused]);
    for (const entry of signalableEntries) {
      if (
        refusedProcessGroupIds.has(entry.processGroupId)
        && groupLiveness.get(entry.processGroupId) === true
      ) {
        quarantinedEntries.add(registeredEntryIdentityKey(entry));
        terminalBlockerFound = true;
      }
    }
    const listenerWaitDeadline = cleanupSliceDeadline(budget.deadline, 2);
    const listenerResults = await Promise.all(registeredEntries.map(
      async (entry) => groupLiveness.get(entry.processGroupId) === true
        ? [`PID ${entry.pid} / PGID ${entry.processGroupId} remained alive after emergency shutdown`]
        : waitForListenersToRefuse(entry, listenerWaitDeadline, budget.signal),
    ));
    let scanQuiescent = true;
    for (const [index, entry] of registeredEntries.entries()) {
      const listenerDiagnostics = listenerResults[index] ?? [];
      if (listenerDiagnostics.length > 0) {
        diagnostics.push(...listenerDiagnostics);
        scanQuiescent = false;
        if (
          quarantinedEntries.has(registeredEntryIdentityKey(entry))
          || protectedStartingReservationIds.has(entry.id)
        ) {
          terminalBlockerFound = true;
        } else {
          transientBlockerFound = true;
        }
        continue;
      }
      if (protectedStartingReservationIds.has(entry.id)) {
        scanQuiescent = false;
        terminalBlockerFound = true;
        continue;
      }
      if (state.startingEntries.has(entry.id)) {
        scanQuiescent = false;
        transientBlockerFound = true;
        continue;
      }
      let temporaryPathFailed = false;
      for (const path of entry.temporaryPaths ?? []) {
        try {
          await removeOwnedPath(path, "Temporary path");
        } catch (error) {
          temporaryPathFailed = true;
          scanQuiescent = false;
          transientBlockerFound = true;
          diagnostics.push(
            `Temporary path cleanup failed for ${path}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      if (temporaryPathFailed) scanQuiescent = false;
    }
    await cleanupStartingReservations(
      directory,
      rootEntry,
      state,
      dependencies,
      budget.deadline,
      budget.signal,
      diagnostics,
      protectedStartingReservationIds,
      false,
    );
    const hasStartingProcess = await hasStartingDescendant(
      directory,
      rootEntry.id,
    );
    const afterScan = await readRegistryTreeState(
      directory,
      rootEntry,
      dependencies,
    );
    diagnostics.push(...afterScan.diagnostics);
    for (const id of afterScan.uncertainStartingReservationIds) {
      protectedStartingReservationIds.add(id);
    }
    const afterScanFingerprint = registryTreeStateFingerprint(afterScan);
    if (
      afterScan.registry.diagnostics.length > 0
      || afterScan.starting.diagnostics.length > 0
      || afterScan.starting.reservations.some(
        (reservation) => protectedStartingReservationIds.has(reservation.id),
      )
    ) {
      terminalBlockerFound = true;
    }
    if (afterScan.starting.reservations.some(
      (reservation) => !protectedStartingReservationIds.has(reservation.id),
    )) {
      transientBlockerFound = true;
    }
    scanQuiescent = scanQuiescent
      && afterScan.diagnostics.length === 0
      && !hasStartingProcess
      && scannedFingerprint === afterScanFingerprint;
    if (scanQuiescent) {
      stableQuiescentScans = previousFingerprint === afterScanFingerprint
        ? stableQuiescentScans + 1
        : 1;
      previousFingerprint = afterScanFingerprint;
    } else {
      stableQuiescentScans = 0;
      previousFingerprint = undefined;
    }
    const unchangedTerminalEvidence = !scanQuiescent
      && terminalBlockerFound
      && !transientBlockerFound
      && scannedFingerprint === afterScanFingerprint;
    if (unchangedTerminalEvidence && Date.now() >= stalledEvidenceDeadline) {
      stoppedAfterUnchangedEvidence = true;
      break;
    }
    if (stableQuiescentScans < 2) {
      if (remainingTime(budget.deadline) === 0 || budget.signal.aborted) break;
      const nextScanDelay = unchangedTerminalEvidence
        ? Math.min(50, Math.max(1, stalledEvidenceDeadline - Date.now()))
        : 50;
      await delay(
        Math.min(nextScanDelay, remainingTime(budget.deadline)),
        budget.signal,
      ).catch(() => undefined);
    }
  }
  if (stableQuiescentScans < 2) {
    diagnostics.push(
      stoppedAfterUnchangedEvidence
        ? "Verification emergency process registry did not quiesce because its final scan found only unchanged terminal evidence after the reserved emergency stall window within the total cleanup deadline"
        : "Verification emergency process registry did not quiesce before the total cleanup deadline",
    );
  }
  return Object.freeze([...new Set(diagnostics)]);
}

async function drainRegistryTreeWithDeadline(
  directory,
  rootEntry,
  shutdownTimeoutMs,
  dependencies,
  discoveredStartingGroups = new Map(),
) {
  const totalBudget = cleanupBudget(
    shutdownTimeoutMs,
    "Verification process cleanup",
  );
  const primaryBudget = cleanupPhase(
    totalBudget,
    totalBudget.deadline - Math.floor(totalBudget.timeoutMs / 2),
    "Verification process cleanup",
  );
  const diagnostics = [];
  const protectedStartingReservationIds = new Set();
  const attemptedSignals = new Set();
  const quarantinedEntries = new Set();
  let emergencyRequired = false;
  try {
    try {
      const primaryDiagnostics = await terminateRegistryTree(
        directory,
        rootEntry,
        shutdownTimeoutMs,
        dependencies,
        primaryBudget,
        protectedStartingReservationIds,
        attemptedSignals,
        quarantinedEntries,
        discoveredStartingGroups,
      );
      diagnostics.push(...primaryDiagnostics);
      emergencyRequired = primaryDiagnostics.length > 0;
    } catch (error) {
      emergencyRequired = true;
      diagnostics.push(
        `Verification process cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      primaryBudget.dispose();
    }
    if (!emergencyRequired) {
      emergencyRequired = !await registryIsCompletelyDrained(directory);
    }
    if (emergencyRequired) {
      try {
        diagnostics.push(...await emergencyDrainRegistryTree(
          directory,
          rootEntry,
          shutdownTimeoutMs,
          dependencies,
          totalBudget,
          protectedStartingReservationIds,
          attemptedSignals,
          quarantinedEntries,
        ));
      } catch (error) {
        diagnostics.push(
          `Verification emergency process cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return Object.freeze([...new Set(diagnostics)]);
  } finally {
    totalBudget.dispose();
  }
}

async function registryIsCompletelyDrained(directory) {
  const [registry, starting, names] = await Promise.all([
    readRegistry(directory),
    readStartingReservations(directory),
    registryNames(directory),
  ]);
  const trackedNames = names.filter((name) => (
    name.endsWith(".json") || name.startsWith(".starting-")
  ));
  return registry.entries.length === 0
    && registry.diagnostics.length === 0
    && starting.reservations.length === 0
    && starting.diagnostics.length === 0
    && trackedNames.length === 0;
}

function observeExit(child) {
  return new Promise((resolveExit) => {
    let settled = false;
    child.once("error", (error) => {
      if (!settled) {
        settled = true;
        resolveExit({ code: null, error, signal: null });
      }
    });
    child.once("exit", (code, signal) => {
      if (!settled) {
        settled = true;
        resolveExit({ code, signal });
      }
    });
  });
}

async function terminateNewProcessGroup(
  pid,
  processGroupId,
  exited,
  shutdownTimeoutMs,
  witness,
) {
  const termStatus = witness();
  if (termStatus.kind === "mismatch") {
    throw new Error(`Refused SIGTERM before ownership revalidation: ${termStatus.diagnostic}`);
  }
  if (termStatus.kind === "live") {
    signalProcessGroup(processGroupId, "SIGTERM");
    await Promise.race([exited, delay(shutdownTimeoutMs)]);
  }
  if (processGroupIsAlive(processGroupId)) {
    const killStatus = witness();
    if (killStatus.kind === "mismatch") {
      throw new Error(
        `Refused SIGKILL before ownership revalidation: ${killStatus.diagnostic}`,
      );
    }
    if (killStatus.kind === "live") {
      signalProcessGroup(processGroupId, "SIGKILL");
      await Promise.race([exited, delay(shutdownTimeoutMs)]);
    }
  }
  if (processIsAlive(pid) || processGroupIsAlive(processGroupId)) {
    throw new Error(
      `PID ${pid} / PGID ${processGroupId} remained alive after initialization cleanup`,
    );
  }
}

function resultExitCode(exit, interruptedBy, timedOut) {
  if (timedOut) return 124;
  if (interruptedBy === "SIGINT") return 130;
  if (interruptedBy === "SIGTERM") return 143;
  if (exit.code !== null) return exit.code;
  if (exit.signal === "SIGINT") return 130;
  if (exit.signal === "SIGTERM") return 143;
  return 1;
}

export async function executeVerificationCommand(request, dependencies = {}) {
  const outputLimitBytes =
    request.outputLimitBytes ?? DEFAULT_DIAGNOSTIC_TAIL_BYTES;
  const shutdownTimeoutMs =
    request.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const listeners = (request.listenerPaths ?? []).map((descriptor) => (
    listenerEndpoint(descriptor).descriptor
  ));
  const temporaryPaths = (request.temporaryPaths ?? []).map(safeTemporaryPath);
  const registryDirectory = await mkdtemp(
    join(tmpdir(), "reserbase-verification-registry-"),
  );
  const entryId = randomUUID();
  const environment = normalizedEnvironment({
    ...request.environment,
    [VERIFICATION_PROCESS_PARENT_ENV]: entryId,
    [VERIFICATION_PROCESS_REGISTRY_ENV]: registryDirectory,
    [VERIFICATION_PROCESS_TOKEN_ENV]: entryId,
    [VERIFICATION_PROCESS_TREE_ROOT_ENV]: entryId,
    [VERIFICATION_PROCESS_ANCESTRY_ENV]: JSON.stringify([entryId]),
  });
  const child = spawn(request.command, request.arguments, {
    cwd: request.cwd,
    detached: process.platform !== "win32",
    env: environment,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stdout = new BoundedOutput(outputLimitBytes);
  const stderr = new BoundedOutput(outputLimitBytes);
  child.stdout?.on("data", (chunk) => {
    stdout.append(chunk);
    request.onStdout?.(chunk.toString());
  });
  child.stderr?.on("data", (chunk) => {
    stderr.append(chunk);
    request.onStderr?.(chunk.toString());
  });
  const exited = observeExit(child);
  const pid = child.pid;
  if (pid === undefined) {
    const exit = await exited;
    const cleanupDiagnostics = [];
    try {
      await removeOwnedPath(
        registryDirectory,
        "Verification process registry",
      );
    } catch (cleanupError) {
      cleanupDiagnostics.push(
        cleanupError instanceof Error
          ? cleanupError.message
          : String(cleanupError),
      );
    }
    return Object.freeze({
      cleanupDiagnostics: Object.freeze(cleanupDiagnostics),
      exitCode: 1,
      registryDiagnostics: cleanupDiagnostics.length === 0
        ? null
        : `Registry retained at ${registryDirectory}.\n${cleanupDiagnostics.join("\n")}`,
      signal: null,
      stderr: `${stderr.value()}${exit.error?.message ?? "Command could not start"}\n`,
      stdout: stdout.value(),
      timedOut: false,
    });
  }
  let rootEntry;
  try {
    const identity = (dependencies.inspectProcess ?? inspectProcess)(pid);
    if (identity === undefined) {
      throw new Error(
        `Verification command process identity could not be registered: ${request.command}`,
      );
    }
    rootEntry = Object.freeze({
      command: [request.command, ...request.arguments].join(" "),
      cwd: resolve(request.cwd),
      id: entryId,
      listeners: Object.freeze(listeners),
      ownerPath: Object.freeze([entryId]),
      ownerToken: entryId,
      parentId: null,
      pid,
      processGroupId: identity.processGroupId,
      processStartIdentity: identity.processStartIdentity,
      registeredAt: Date.now(),
      temporaryPaths: Object.freeze(temporaryPaths),
      treeRootId: entryId,
    });
    await (dependencies.writeRegistryEntry ?? writeRegistryEntry)(
      registryDirectory,
      rootEntry,
    );
  } catch (error) {
    const cleanupDiagnostics = [];
    let cleanupRootEntry = rootEntry;
    const initialStartingGroups = new Map();
    try {
      const registrarIdentity = inspectProcess(process.pid);
      if (registrarIdentity === undefined) {
        throw new Error("Verification registrar identity could not be reserved");
      }
      const startingReservationBase = Object.freeze({
        command: [request.command, ...request.arguments].join(" "),
        cwd: resolve(request.cwd),
        id: entryId,
        listeners: Object.freeze(listeners),
        ownerPath: Object.freeze([entryId]),
        ownerToken: entryId,
        parentId: null,
        registeredAt: rootEntry?.registeredAt ?? Date.now(),
        registrarPid: process.pid,
        registrarProcessStartIdentity: registrarIdentity.processStartIdentity,
        temporaryPaths: Object.freeze(temporaryPaths),
        treeRootId: entryId,
      });
      await writeStartingReservation(registryDirectory, Object.freeze({
        ...startingReservationBase,
        ...(cleanupRootEntry === undefined ? {} : {
          pid: cleanupRootEntry.pid,
          processGroupId: cleanupRootEntry.processGroupId,
          processStartIdentity: cleanupRootEntry.processStartIdentity,
        }),
      }));
      if (cleanupRootEntry === undefined) {
        const scanOwnerToken = dependencies.processIdentitiesWithOwnerToken
          ?? processIdentitiesWithOwnerToken;
        const scan = scanOwnerToken(entryId);
        if (scan.diagnostics.length > 0) {
          throw new Error(scan.diagnostics.join("\n"));
        }
        if (scan.identities.length > 0) initialStartingGroups.set(entryId, scan);
        const identity = scan.identities.find((candidate) => candidate.pid === pid)
          ?? scan.identities[0];
        if (identity === undefined && processIsAlive(pid)) {
          throw new Error(
            `Live PID ${pid} was absent from a successful owner-token process scan`,
          );
        }
        cleanupRootEntry = Object.freeze({
          ...startingReservationBase,
          pid: identity?.pid ?? pid,
          processGroupId: identity?.processGroupId ?? pid,
          processStartIdentity: identity?.processStartIdentity ?? "absent",
        });
        await writeStartingReservation(registryDirectory, Object.freeze({
          ...startingReservationBase,
          pid: cleanupRootEntry.pid,
          processGroupId: cleanupRootEntry.processGroupId,
          processStartIdentity: cleanupRootEntry.processStartIdentity,
        }));
      }
      cleanupDiagnostics.push(...await drainRegistryTreeWithDeadline(
        registryDirectory,
        cleanupRootEntry,
        shutdownTimeoutMs,
        dependencies,
        initialStartingGroups,
      ));
      if (cleanupDiagnostics.length === 0) {
        await removeEntryArtifacts(registryDirectory, cleanupRootEntry);
      }
    } catch (cleanupError) {
      cleanupDiagnostics.push(
        cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
      );
    }
    if (cleanupDiagnostics.length === 0) {
      if (await registryIsCompletelyDrained(registryDirectory)) {
        try {
          await removeOwnedPath(
            registryDirectory,
            "Verification process registry",
          );
        } catch (cleanupError) {
          cleanupDiagnostics.push(
            cleanupError instanceof Error
              ? cleanupError.message
              : String(cleanupError),
          );
        }
      } else {
        cleanupDiagnostics.push(
          "Verification process registry retained because complete cleanup could not be proved",
        );
      }
    }
    return Object.freeze({
      cleanupDiagnostics: Object.freeze(cleanupDiagnostics),
      exitCode: 1,
      registryDiagnostics: cleanupDiagnostics.length === 0
        ? null
        : `Registry retained at ${registryDirectory}.\n${cleanupDiagnostics.join("\n")}`,
      signal: null,
      stderr: `${stderr.value()}${error instanceof Error ? error.message : String(error)}\n`,
      stdout: stdout.value(),
      timedOut: false,
    });
  }

  let interruptedBy = null;
  let timedOut = false;
  let cleanupPromise;
  const cleanup = () => {
    cleanupPromise ??= drainRegistryTreeWithDeadline(
      registryDirectory,
      rootEntry,
      shutdownTimeoutMs,
      dependencies,
    );
    return cleanupPromise;
  };
  const abort = () => {
    const reason = request.abortSignal?.reason;
    if (typeof reason === "object"
      && reason !== null
      && reason.name === "TimeoutError") {
      timedOut = true;
    }
    interruptedBy = reason === "SIGINT" ? "SIGINT" : "SIGTERM";
    void cleanup().catch(() => undefined);
  };
  request.abortSignal?.addEventListener("abort", abort, { once: true });
  if (request.abortSignal?.aborted === true) abort();
  let timeout;
  if (request.timeoutMs !== undefined) {
    timeout = setTimeout(() => {
      timedOut = true;
      interruptedBy = "SIGTERM";
      void cleanup().catch(() => undefined);
    }, request.timeoutMs);
    timeout.unref();
  }

  const interruption = new Promise((resolveInterruption) => {
    const observeInterruption = () => resolveInterruption(undefined);
    request.abortSignal?.addEventListener("abort", observeInterruption, {
      once: true,
    });
    if (request.abortSignal?.aborted === true) observeInterruption();
    if (request.timeoutMs !== undefined) {
      setTimeout(observeInterruption, request.timeoutMs).unref();
    }
  });
  const firstOutcome = await Promise.race([
    exited.then((value) => ({ kind: "exit", value })),
    interruption.then(() => ({ kind: "interruption" })),
  ]);
  if (firstOutcome.kind === "interruption") await cleanup();
  const exit = firstOutcome.kind === "exit"
    ? firstOutcome.value
    : await Promise.race([
        exited,
        delay(Math.max(100, shutdownTimeoutMs * 2)).then(() => ({
          code: null,
          signal: interruptedBy,
        })),
      ]);
  clearTimeout(timeout);
  request.abortSignal?.removeEventListener("abort", abort);
  const cleanupDiagnostics = [...await cleanup()];
  await new Promise((resolveImmediate) => setImmediate(resolveImmediate));
  if (
    cleanupDiagnostics.length === 0
    && !await registryIsCompletelyDrained(registryDirectory)
  ) {
    cleanupDiagnostics.push(
      "Verification process registry retained because complete cleanup could not be proved",
    );
  }
  let registryDiagnostics = null;
  if (cleanupDiagnostics.length === 0) {
    try {
      await removeOwnedPath(
        registryDirectory,
        "Verification process registry",
      );
    } catch (cleanupError) {
      cleanupDiagnostics.push(
        cleanupError instanceof Error
          ? cleanupError.message
          : String(cleanupError),
      );
    }
  }
  if (cleanupDiagnostics.length > 0) {
    registryDiagnostics = new BoundedOutput(DEFAULT_DIAGNOSTIC_TAIL_BYTES);
    registryDiagnostics.append(Buffer.from([
      `Registry retained at ${registryDirectory}.`,
      ...cleanupDiagnostics,
    ].join("\n")));
  }

  return Object.freeze({
    cleanupDiagnostics: Object.freeze(cleanupDiagnostics),
    exitCode: cleanupDiagnostics.length > 0
      ? resultExitCode(exit, interruptedBy, timedOut) || 1
      : resultExitCode(exit, interruptedBy, timedOut),
    registryDiagnostics: registryDiagnostics?.value() ?? null,
    signal: interruptedBy ?? exit.signal,
    stderr: stderr.value(),
    stdout: stdout.value(),
    timedOut,
  });
}
