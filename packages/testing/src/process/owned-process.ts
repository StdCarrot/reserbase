import {
  execFileSync,
  spawn,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { randomUUID } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";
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
import { fileURLToPath } from "node:url";

export const OWNED_PROCESS_REGISTRY_ENV =
  "RESERBASE_VERIFICATION_PROCESS_REGISTRY";
export const OWNED_PROCESS_PARENT_ENV =
  "RESERBASE_VERIFICATION_PROCESS_OWNER";
export const OWNED_PROCESS_TOKEN_ENV =
  "RESERBASE_VERIFICATION_PROCESS_TOKEN";
export const OWNED_PROCESS_TREE_ROOT_ENV =
  "RESERBASE_VERIFICATION_PROCESS_TREE_ROOT";
export const OWNED_PROCESS_ANCESTRY_ENV =
  "RESERBASE_VERIFICATION_PROCESS_ANCESTRY";
export const OWNED_PROCESS_SCAN_ARGUMENTS = Object.freeze({
  darwin: Object.freeze([
    "eww", "-ax", "-o", "pid=", "-o", "pgid=", "-o", "lstart=",
    "-o", "command=",
  ]),
  linux: Object.freeze([
    "eww", "-e", "-o", "pid=", "-o", "pgid=", "-o", "lstart=",
    "-o", "command=",
  ]),
});

export interface OwnedProcessOptions {
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd: string | URL;
  readonly environment?: Readonly<NodeJS.ProcessEnv>;
  readonly listenerPaths?: readonly string[];
  readonly outputLimitBytes?: number;
  readonly processSignalHandling?: "caller" | "caller-sigint" | "managed";
  readonly shutdownTimeoutMs?: number;
  readonly temporaryPaths?: readonly string[];
}

export interface OwnedProcessExit {
  readonly code: number | null;
  readonly error?: Error;
  readonly signal: NodeJS.Signals | null;
}

export interface OwnedProcessReadinessOptions {
  readonly description: string;
  readonly pollIntervalMs?: number;
  readonly signal?: AbortSignal;
  readonly timeoutMs: number;
}

export interface OwnedProcess {
  readonly pid: number;
  readonly processGroupId: number;
  readonly stderr: string;
  readonly stdout: string;
  close(): Promise<void>;
  waitForExit(): Promise<OwnedProcessExit>;
  waitUntilReady(
    condition: (signal: AbortSignal) => boolean | Promise<boolean>,
    options: OwnedProcessReadinessOptions,
  ): Promise<void>;
}

type RegistryEntry = Readonly<{
  command: string;
  cwd: string;
  id: string;
  listeners: readonly string[];
  ownerPath: readonly string[];
  parentId: string | null;
  pid: number;
  processGroupId: number;
  processStartIdentity: string;
  ownerToken: string;
  registeredAt: number;
  temporaryPaths: readonly string[];
  treeRootId: string;
}>;

type RegistryReadResult = Readonly<{
  diagnostics: readonly string[];
  entries: readonly RegistryEntry[];
}>;

type StartingReservation = Readonly<{
  command: string;
  cwd: string;
  id: string;
  listeners: readonly string[];
  ownerPath: readonly string[];
  ownerToken: string;
  parentId: string | null;
  registeredAt: number;
  registrarPid: number;
  registrarProcessStartIdentity: string;
  temporaryPaths: readonly string[];
  treeRootId: string;
  pid?: number;
  processGroupId?: number;
  processStartIdentity?: string;
}>;

type StartingReservationReadResult = Readonly<{
  diagnostics: readonly string[];
  reservations: readonly StartingReservation[];
}>;

type OwnerTokenIdentityScan = Readonly<{
  diagnostics: readonly string[];
  identities: readonly Readonly<{
    pid: number;
    processGroupId: number;
    processStartIdentity: string;
  }>[];
}>;

type ListenerEndpoint = Readonly<{
  descriptor: string;
  host: string;
  port: number;
}>;

type OwnedProcessDependencies = Readonly<{
  afterClosingMarker?: (signal: AbortSignal) => void | Promise<void>;
  beforeRegistryCommit?: (entry: RegistryEntry) => void | Promise<void>;
  inspectProcess?: typeof inspectProcess;
  observeInitializationOwner?: (owned: OwnedProcess) => void;
  processIdentitiesWithOwnerToken?: typeof processIdentitiesWithOwnerToken;
  processGroupHasOwnerToken?: typeof processGroupHasOwnerToken;
  terminateNewProcessGroup?: typeof terminateNewProcessGroup;
  waitForListenersToRefuse?: typeof waitForListenersToRefuse;
  writeRegistryEntry?: typeof writeRegistryEntry;
}>;

const DEFAULT_OUTPUT_LIMIT_BYTES = 64 * 1_024;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;
const DEFAULT_READINESS_POLL_INTERVAL_MS = 50;

class BoundedOutput {
  private omittedBytes = 0;
  private tail = Buffer.alloc(0);

  constructor(private readonly limitBytes: number) {}

  append(chunk: Buffer) {
    const combined = Buffer.concat([this.tail, chunk]);
    if (combined.length <= this.limitBytes) {
      this.tail = combined;
      return;
    }
    const omitted = combined.length - this.limitBytes;
    this.omittedBytes += omitted;
    this.tail = combined.subarray(omitted);
  }

  value() {
    const tail = this.tail.toString("utf8");
    return this.omittedBytes === 0
      ? tail
      : `[diagnostic output truncated: ${this.omittedBytes} bytes omitted]\n${tail}`;
  }
}

export class OwnedProcessCleanupError extends Error {
  readonly diagnostics: readonly string[];

  constructor(diagnostics: readonly string[]) {
    super(`Owned process cleanup could not be proved:\n${diagnostics.join("\n")}`);
    this.name = "OwnedProcessCleanupError";
    this.diagnostics = Object.freeze([...diagnostics]);
  }
}

function normalizedEnvironment(environment: Readonly<NodeJS.ProcessEnv>) {
  return Object.fromEntries(
    Object.entries(environment).filter((entry): entry is [string, string] => (
      entry[1] !== undefined
    )),
  ) as NodeJS.ProcessEnv;
}

function inheritedOwnerPath(
  environment: Readonly<NodeJS.ProcessEnv>,
  parentId: string | null,
) {
  const serialized = environment[OWNED_PROCESS_ANCESTRY_ENV];
  if (serialized === undefined) return parentId === null ? [] : [parentId];
  let value: unknown;
  try {
    value = JSON.parse(serialized);
  } catch {
    throw new TypeError("The owned process ancestry environment is invalid");
  }
  if (
    !Array.isArray(value)
    || !value.every((id) => typeof id === "string" && id.length > 0)
    || (parentId !== null && value.at(-1) !== parentId)
  ) {
    throw new TypeError("The owned process ancestry environment is invalid");
  }
  return value as string[];
}

function errorCode(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error
    ? error.code
    : undefined;
}

function inspectProcess(pid: number) {
  try {
    const output = execFileSync(
      "ps",
      ["-o", "pgid=", "-o", "lstart=", "-p", String(pid)],
      { encoding: "utf8" },
    ).trim();
    const match = /^(\d+)\s+(.+)$/u.exec(output);
    if (match?.[1] === undefined || match[2] === undefined) {
      return undefined;
    }
    return Object.freeze({
      processGroupId: Number(match[1]),
      processStartIdentity: match[2].trim(),
    });
  } catch (error) {
    if (errorCode(error) === "ESRCH" || errorCode(error) === 1) {
      return undefined;
    }
    return undefined;
  }
}

function processIdsInGroup(processGroupId: number) {
  try {
    // Darwin can select a group without scanning unrelated processes.
    const selection = process.platform === "darwin"
      ? ["-g", String(processGroupId)]
      : ["-ax"];
    return execFileSync(
      "ps",
      [...selection, "-o", "pid=", "-o", "pgid=", "-o", "state="],
      {
        encoding: "utf8",
      },
    ).split("\n").flatMap((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*$/u.exec(line);
      return match?.[1] !== undefined
        && Number(match[2]) === processGroupId
        && match[3]?.startsWith("Z") === false
        ? [Number(match[1])]
        : [];
    });
  } catch {
    return undefined;
  }
}

function processHasOwnerToken(pid: number, ownerToken: string) {
  try {
    const commandAndEnvironment = execFileSync(
      "ps",
      ["eww", "-p", String(pid), "-o", "command="],
      { encoding: "utf8", maxBuffer: 4 * 1_024 * 1_024 },
    );
    return commandAndEnvironment.split(/\s+/u).includes(
      `${OWNED_PROCESS_TOKEN_ENV}=${ownerToken}`,
    );
  } catch {
    return false;
  }
}

function processGroupHasOwnerToken(processGroupId: number, ownerToken: string) {
  return (processIdsInGroup(processGroupId) ?? []).some(
    (pid) => processHasOwnerToken(pid, ownerToken),
  );
}

function processIdentitiesWithOwnerToken(
  ownerToken: string,
): OwnerTokenIdentityScan {
  const expectedToken = `${OWNED_PROCESS_TOKEN_ENV}=${ownerToken}`;
  const scanArguments = process.platform === "darwin"
    || process.platform === "linux"
    ? OWNED_PROCESS_SCAN_ARGUMENTS[process.platform]
    : undefined;
  if (scanArguments === undefined) {
    return Object.freeze({
      diagnostics: Object.freeze([
        `Owner-token process scan is unsupported on ${process.platform}`,
      ]),
      identities: Object.freeze([]),
    });
  }
  let processLines: string[];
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
  const byProcessGroup = new Map<number, (typeof identities)[number]>();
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

function processGroupIsAlive(processGroupId: number) {
  try {
    process.kill(process.platform === "win32" ? processGroupId : -processGroupId, 0);
  } catch (error) {
    if (errorCode(error) === "ESRCH") {
      return false;
    }
    if (errorCode(error) !== "EPERM") {
      throw error;
    }
  }
  if (process.platform !== "win32") {
    const processIds = processIdsInGroup(processGroupId);
    if (processIds !== undefined) return processIds.length > 0;
  }
  return true;
}

function processIsAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (errorCode(error) === "ESRCH") {
      return false;
    }
    if (errorCode(error) === "EPERM") {
      return true;
    }
    throw error;
  }
}

function signalProcessGroup(processGroupId: number, signal: NodeJS.Signals) {
  try {
    process.kill(
      process.platform === "win32" ? processGroupId : -processGroupId,
      signal,
    );
  } catch (error) {
    if (errorCode(error) !== "ESRCH" && errorCode(error) !== "EPERM") {
      throw error;
    }
  }
}

function delay(milliseconds: number, signal?: AbortSignal) {
  return new Promise<void>((resolveDelay, rejectDelay) => {
    if (signal?.aborted === true) {
      rejectDelay(signal.reason);
      return;
    }
    const abort = () => {
      clearTimeout(timeout);
      rejectDelay(signal?.reason);
    };
    const timeout = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolveDelay();
    }, milliseconds);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

function safeTemporaryPath(path: string) {
  const absolutePath = resolve(path);
  if (!isAbsolute(path) || dirname(absolutePath) === absolutePath) {
    throw new TypeError("Owned process temporary paths must be absolute non-root paths");
  }
  return absolutePath;
}

async function canonicalPathWithMissingTail(path: string) {
  let existingAncestor = resolve(path);
  const missingNames: string[] = [];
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

function pathContains(parent: string, child: string) {
  const descendant = relative(parent, child);
  return descendant === ""
    || (
      descendant !== ".."
      && !descendant.startsWith(`..${sep}`)
      && !isAbsolute(descendant)
    );
}

function pathScopesOverlap(left: string, right: string) {
  return pathContains(left, right) || pathContains(right, left);
}

async function pathScopesOverlapOnDisk(left: string, right: string) {
  const resolvedLeft = resolve(left);
  const resolvedRight = resolve(right);
  if (pathScopesOverlap(resolvedLeft, resolvedRight)) return true;
  return pathScopesOverlap(
    await canonicalPathWithMissingTail(resolvedLeft),
    await canonicalPathWithMissingTail(resolvedRight),
  );
}

async function assertTemporaryPathsDoNotContainTemporaryRoot(
  temporaryPaths: readonly string[],
) {
  for (const path of temporaryPaths) {
    if (await temporaryPathContainsTemporaryRoot(path)) {
      throw new TypeError(
        "Owned process temporary paths must not target the process temporary root or its ancestor",
      );
    }
  }
}

async function temporaryPathContainsTemporaryRoot(path: string) {
  return pathContains(
    await canonicalPathWithMissingTail(path),
    await canonicalPathWithMissingTail(tmpdir()),
  );
}

async function removeOwnedPath(
  path: string,
  retainedDescription: string,
) {
  const absolutePath = safeTemporaryPath(path);
  let containsTemporaryRoot: boolean;
  try {
    containsTemporaryRoot = await temporaryPathContainsTemporaryRoot(absolutePath);
  } catch (error) {
    throw new OwnedProcessCleanupError([
      `${retainedDescription} retained at ${absolutePath} because process temporary-root containment could not be checked: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  if (containsTemporaryRoot) {
    throw new OwnedProcessCleanupError([
      `${retainedDescription} retained at ${absolutePath} because it contains the process temporary root`,
    ]);
  }
  await rm(absolutePath, { force: true, recursive: true });
}

async function assertTemporaryPathsDoNotOverlapRegistry(
  temporaryPaths: readonly string[],
  registryDirectory: string,
) {
  for (const path of temporaryPaths) {
    if (await pathScopesOverlapOnDisk(path, registryDirectory)) {
      throw new TypeError(
        `Owned process temporary path ${path} must not overlap the owned process registry ${registryDirectory}`,
      );
    }
  }
}

function listenerEndpoint(descriptor: string): ListenerEndpoint {
  let url: URL;
  try {
    url = new URL(descriptor);
  } catch {
    throw new TypeError(
      `Owned process listener descriptor must be an explicit loopback HTTP(S) origin: ${descriptor}`,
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
      `Owned process listener descriptor must be an explicit loopback HTTP(S) origin: ${descriptor}`,
    );
  }
  return Object.freeze({ descriptor, host, port });
}

function registryEntry(value: unknown, name: string): RegistryEntry {
  if (typeof value !== "object" || value === null) {
    throw new TypeError("entry shape is invalid");
  }
  const candidate = value as Partial<RegistryEntry>;
  if (
    typeof candidate.command !== "string"
    || typeof candidate.cwd !== "string"
    || typeof candidate.id !== "string"
    || `${candidate.id}.json` !== name
    || !Array.isArray(candidate.listeners)
    || !candidate.listeners.every((listener) => typeof listener === "string")
    || !(candidate.parentId === null || typeof candidate.parentId === "string")
    || !Array.isArray(candidate.ownerPath)
    || !candidate.ownerPath.every((id) => typeof id === "string" && id.length > 0)
    || new Set(candidate.ownerPath).size !== candidate.ownerPath.length
    || !Number.isSafeInteger(candidate.pid)
    || (candidate.pid ?? 0) < 1
    || !Number.isSafeInteger(candidate.processGroupId)
    || (candidate.processGroupId ?? 0) < 1
    || typeof candidate.processStartIdentity !== "string"
    || typeof candidate.ownerToken !== "string"
    || candidate.ownerToken.length < 1
    || !Number.isFinite(candidate.registeredAt)
    || !Array.isArray(candidate.temporaryPaths)
    || !candidate.temporaryPaths.every((path) => typeof path === "string")
    || typeof candidate.treeRootId !== "string"
    || candidate.treeRootId.length < 1
    || candidate.ownerPath[0] !== candidate.treeRootId
    || candidate.ownerPath.at(-1) !== candidate.id
    || (candidate.parentId === null
      ? candidate.ownerPath.length !== 1
      : candidate.ownerPath.at(-2) !== candidate.parentId)
  ) {
    throw new TypeError("entry shape is invalid");
  }
  candidate.listeners.forEach(listenerEndpoint);
  candidate.temporaryPaths.forEach(safeTemporaryPath);
  return candidate as RegistryEntry;
}

async function writeRegistryEntry(directory: string, entry: RegistryEntry) {
  await mkdir(directory, { recursive: true });
  const pendingPath = join(directory, `.${entry.id}.${process.pid}.tmp`);
  await writeFile(pendingPath, JSON.stringify(entry), { flag: "wx" });
  await rename(pendingPath, join(directory, `${entry.id}.json`));
}

function closingMarkerPath(directory: string, rootId: string) {
  return join(directory, `.closing-${rootId}`);
}

function startingMarkerPath(directory: string, entryId: string) {
  return join(directory, `.starting-${entryId}`);
}

function startingReservation(
  value: unknown,
  name: string,
): StartingReservation {
  if (typeof value !== "object" || value === null) {
    throw new TypeError("starting reservation shape is invalid");
  }
  const candidate = value as Partial<StartingReservation>;
  const entryId = /^\.starting-(.+)$/u.exec(name)?.[1];
  const hasIdentity = candidate.pid !== undefined
    || candidate.processGroupId !== undefined
    || candidate.processStartIdentity !== undefined;
  if (
    entryId === undefined
    || candidate.id !== entryId
    || typeof candidate.command !== "string"
    || typeof candidate.cwd !== "string"
    || !Array.isArray(candidate.listeners)
    || !candidate.listeners.every((listener) => typeof listener === "string")
    || !Array.isArray(candidate.ownerPath)
    || !candidate.ownerPath.every((id) => typeof id === "string" && id.length > 0)
    || new Set(candidate.ownerPath).size !== candidate.ownerPath.length
    || candidate.ownerPath.at(-1) !== candidate.id
    || !(candidate.parentId === null || typeof candidate.parentId === "string")
    || (candidate.parentId === null
      ? candidate.ownerPath.length !== 1
      : candidate.ownerPath.at(-2) !== candidate.parentId)
    || typeof candidate.ownerToken !== "string"
    || candidate.ownerToken.length < 1
    || !Number.isFinite(candidate.registeredAt)
    || !Number.isSafeInteger(candidate.registrarPid)
    || (candidate.registrarPid ?? 0) < 1
    || typeof candidate.registrarProcessStartIdentity !== "string"
    || !Array.isArray(candidate.temporaryPaths)
    || !candidate.temporaryPaths.every((path) => typeof path === "string")
    || typeof candidate.treeRootId !== "string"
    || candidate.treeRootId.length < 1
    || candidate.ownerPath[0] !== candidate.treeRootId
    || (hasIdentity && (
      !Number.isSafeInteger(candidate.pid)
      || (candidate.pid ?? 0) < 1
      || !Number.isSafeInteger(candidate.processGroupId)
      || (candidate.processGroupId ?? 0) < 1
      || typeof candidate.processStartIdentity !== "string"
    ))
  ) {
    throw new TypeError("starting reservation shape is invalid");
  }
  candidate.listeners.forEach(listenerEndpoint);
  candidate.temporaryPaths.forEach(safeTemporaryPath);
  return candidate as StartingReservation;
}

async function writeStartingReservation(
  directory: string,
  reservation: StartingReservation,
) {
  const pendingPath = join(
    directory,
    `.starting-${reservation.id}.${process.pid}.${randomUUID()}.tmp`,
  );
  await writeFile(pendingPath, JSON.stringify(reservation), { flag: "wx" });
  await rename(pendingPath, startingMarkerPath(directory, reservation.id));
}

function writeStartingReservationSync(
  directory: string,
  reservation: StartingReservation,
) {
  const pendingPath = join(
    directory,
    `.starting-${reservation.id}.${process.pid}.${randomUUID()}.tmp`,
  );
  writeFileSync(pendingPath, JSON.stringify(reservation), { flag: "wx" });
  renameSync(pendingPath, startingMarkerPath(directory, reservation.id));
}

async function registryNames(directory: string) {
  try {
    return await readdir(directory);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  }
}

async function readStartingReservations(
  directory: string,
): Promise<StartingReservationReadResult> {
  const diagnostics: string[] = [];
  const reservations: StartingReservation[] = [];
  const names = (await registryNames(directory)).filter(
    (name) => name.startsWith(".starting-") && !name.endsWith(".tmp"),
  );
  for (const name of names) {
    try {
      reservations.push(startingReservation(
        JSON.parse(await readFile(join(directory, name), "utf8")),
        name,
      ));
    } catch (error) {
      diagnostics.push(
        `${name}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return Object.freeze({
    diagnostics: Object.freeze(diagnostics),
    reservations: Object.freeze(reservations),
  });
}

async function registryIsCompletelyDrained(directory: string) {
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

async function removeCompletelyDrainedRegistry(directory: string) {
  if (!await registryIsCompletelyDrained(directory)) {
    throw new OwnedProcessCleanupError([
      "Owned process registry retained because complete cleanup could not be proved",
    ]);
  }
  await removeOwnedPath(directory, "Owned process registry");
}

async function failAfterNoChildCleanup(
  error: unknown,
  temporaryPaths: readonly string[],
  registryDirectory?: string,
  ownsRegistry = false,
): Promise<never> {
  const diagnostics: string[] = [];
  for (const path of temporaryPaths) {
    if (registryDirectory !== undefined) {
      try {
        if (await pathScopesOverlapOnDisk(path, registryDirectory)) {
          diagnostics.push(
            `Temporary path retained at ${path} because it overlaps the owned process registry ${registryDirectory}`,
          );
          continue;
        }
      } catch (cleanupError) {
        diagnostics.push(
          `Temporary path retained at ${path} because registry overlap could not be checked: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
        );
        continue;
      }
    }
    try {
      await removeOwnedPath(path, "Temporary path");
    } catch (cleanupError) {
      diagnostics.push(
        `Temporary path cleanup failed for ${path}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
      );
    }
  }
  if (ownsRegistry && registryDirectory !== undefined) {
    try {
      if (await registryIsCompletelyDrained(registryDirectory)) {
        await removeOwnedPath(registryDirectory, "Owned process registry");
      } else {
        diagnostics.push(
          `Owned process registry retained at ${registryDirectory} because no-child cleanup could not prove it was drained`,
        );
      }
    } catch (cleanupError) {
      diagnostics.push(
        `Owned process registry cleanup failed for ${registryDirectory}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
      );
    }
  }
  const primaryError = error instanceof Error ? error : new Error(String(error));
  if (diagnostics.length > 0) {
    attachOwnedProcessCleanupDiagnostics(
      primaryError,
      new OwnedProcessCleanupError(diagnostics),
    );
  }
  throw primaryError;
}

async function hasStartingDescendant(directory: string, rootId: string) {
  const names = (await registryNames(directory)).filter(
    (name) => name.startsWith(".starting-"),
  );
  for (const name of names) {
    try {
      const value = JSON.parse(await readFile(join(directory, name), "utf8")) as {
        readonly ownerPath?: unknown;
      };
      if (
        Array.isArray(value.ownerPath)
        && value.ownerPath.includes(rootId)
      ) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function entryDescendsFrom(
  entryId: string,
  rootId: string,
  entries: readonly RegistryEntry[],
) {
  const requestedEntry = entries.find((entry) => entry.id === entryId);
  if (requestedEntry?.ownerPath.includes(rootId) === true) return true;
  const entriesById = new Map(entries.map((entry) => [entry.id, entry]));
  const visited = new Set<string>();
  let currentId: string | null = entryId;
  while (currentId !== null && !visited.has(currentId)) {
    if (currentId === rootId) return true;
    visited.add(currentId);
    currentId = entriesById.get(currentId)?.parentId ?? null;
  }
  return false;
}

async function assertRegistryTreeOpen(
  directory: string,
  ownerPath: readonly string[],
) {
  if (ownerPath.length === 0) return;
  const names = await registryNames(directory);
  const closingRootIds = names.flatMap((name) => {
    const match = /^\.closing-(.+)$/u.exec(name);
    return match?.[1] === undefined ? [] : [match[1]];
  });
  if (closingRootIds.some((closingId) => ownerPath.includes(closingId))) {
    throw new Error("The owned process tree is closing and cannot accept new processes");
  }
}

async function readRegistry(directory: string): Promise<RegistryReadResult> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return Object.freeze({ diagnostics: Object.freeze([]), entries: Object.freeze([]) });
    }
    throw error;
  }
  const diagnostics: string[] = [];
  const entries: RegistryEntry[] = [];
  for (const name of names.filter((candidate) => candidate.endsWith(".json"))) {
    try {
      entries.push(registryEntry(
        JSON.parse(await readFile(join(directory, name), "utf8")),
        name,
      ));
    } catch (error) {
      // A sibling owner may atomically remove its entry after this directory
      // snapshot while concurrent registry trees are closing.
      if (errorCode(error) === "ENOENT") continue;
      diagnostics.push(
        `${name}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return Object.freeze({
    diagnostics: Object.freeze(diagnostics),
    entries: Object.freeze(entries),
  });
}

function descendantEntries(
  rootEntry: RegistryEntry,
  entries: readonly RegistryEntry[],
) {
  const descendants = new Set([rootEntry.id]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of entries) {
      if (
        (entry.ownerPath.includes(rootEntry.id)
          || (entry.parentId !== null && descendants.has(entry.parentId)))
        && !descendants.has(entry.id)
      ) {
        descendants.add(entry.id);
        changed = true;
      }
    }
  }
  const selected = entries.filter((entry) => descendants.has(entry.id));
  if (!selected.some((entry) => entry.id === rootEntry.id)) {
    selected.push(rootEntry);
  }
  const entriesById = new Map(selected.map((entry) => [entry.id, entry]));
  const depths = new Map<string, number>();
  const depth = (entry: RegistryEntry, visiting = new Set<string>()): number => {
    const cached = depths.get(entry.id);
    if (cached !== undefined) return cached;
    const rootIndex = entry.ownerPath.indexOf(rootEntry.id);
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

function darwinRegisteredGroupStatus(entry: RegistryEntry) {
  if (!processIsAlive(-entry.processGroupId)) {
    return { kind: "absent" as const };
  }
  let output: string;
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
  const expectedToken = `${OWNED_PROCESS_TOKEN_ENV}=${entry.ownerToken}`;
  let leader: string | undefined;
  let hasLiveMember = false;
  let hasOwnerToken = false;
  for (const line of output.trim().split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/u.exec(line);
    if (match === null || Number(match[2]) !== entry.processGroupId
        || match[3] === undefined || match[4] === undefined || match[5] === undefined) {
      return undefined;
    }
    if (Number(match[1]) === entry.pid) leader = match[4];
    if (match[3].startsWith("Z")) continue;
    hasLiveMember = true;
    hasOwnerToken ||= match[5].split(/\s+/u).includes(expectedToken);
  }
  if (!hasLiveMember) return { kind: "absent" as const };

  // A live PID missing from the group may have been reused outside it.
  if (leader === undefined && processIsAlive(entry.pid)) return undefined;
  const identityMatches = leader === undefined || leader === entry.processStartIdentity;
  if (identityMatches && hasOwnerToken) return { kind: "live" as const };
  if (!processGroupIsAlive(entry.processGroupId)) return { kind: "absent" as const };
  return {
    diagnostic: `PID ${entry.pid} / PGID ${entry.processGroupId} `
      + (identityMatches
        ? "has no live member with the registered owner token"
        : "no longer matches registered start identity"),
    kind: "mismatch" as const,
  };
}

function matchingLiveEntry(
  entry: RegistryEntry,
  groupHasOwnerToken = processGroupHasOwnerToken,
) {
  if (process.platform === "darwin" && groupHasOwnerToken === processGroupHasOwnerToken) {
    const status = darwinRegisteredGroupStatus(entry);
    if (status !== undefined) return status;
  }
  if (!processGroupIsAlive(entry.processGroupId)) {
    return { kind: "absent" as const };
  }
  const identity = inspectProcess(entry.pid);
  if (
    identity === undefined
    && process.platform !== "win32"
    && !processIsAlive(entry.pid)
  ) {
    const hasOwnerToken = groupHasOwnerToken(entry.processGroupId, entry.ownerToken);
    if (!hasOwnerToken && !processGroupIsAlive(entry.processGroupId)) {
      return { kind: "absent" as const };
    }
    return hasOwnerToken
      ? { kind: "live" as const }
      : {
          kind: "mismatch" as const,
          diagnostic: `PID ${entry.pid} / PGID ${entry.processGroupId} has no live member with the registered owner token`,
        };
  }
  if (
    identity === undefined
    || identity.processGroupId !== entry.processGroupId
    || identity.processStartIdentity !== entry.processStartIdentity
  ) {
    if (!processGroupIsAlive(entry.processGroupId)) return { kind: "absent" as const };
    return {
      kind: "mismatch" as const,
      diagnostic: `PID ${entry.pid} / PGID ${entry.processGroupId} no longer matches registered start identity`,
    };
  }
  if (!groupHasOwnerToken(entry.processGroupId, entry.ownerToken)) {
    if (!processGroupIsAlive(entry.processGroupId)) return { kind: "absent" as const };
    return {
      kind: "mismatch" as const,
      diagnostic: `PID ${entry.pid} / PGID ${entry.processGroupId} has no live member with the registered owner token`,
    };
  }
  return { kind: "live" as const };
}

function matchingNewProcessGroup(
  pid: number,
  processGroupId: number,
  ownerToken: string,
  groupHasOwnerToken = processGroupHasOwnerToken,
) {
  if (!processGroupIsAlive(processGroupId)) {
    return { kind: "absent" as const };
  }
  if (!groupHasOwnerToken(processGroupId, ownerToken)) {
    if (!processGroupIsAlive(processGroupId)) return { kind: "absent" as const };
    return {
      kind: "mismatch" as const,
      diagnostic: `PID ${pid} / PGID ${processGroupId} has no live member with the just-created owner token`,
    };
  }
  return { kind: "live" as const };
}

function entriesFromStartingReservation(
  reservation: StartingReservation,
  scan: OwnerTokenIdentityScan,
): readonly RegistryEntry[] {
  const identities = new Map<number, Readonly<{
    pid: number;
    processGroupId: number;
    processStartIdentity: string;
  }>>();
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

function registrarReservationStatus(reservation: StartingReservation) {
  if (!processIsAlive(reservation.registrarPid)) {
    return Object.freeze({ kind: "absent" as const });
  }
  const identity = inspectProcess(reservation.registrarPid);
  if (identity === undefined) {
    return Object.freeze({
      diagnostic: `Starting-reservation registrar PID ${reservation.registrarPid} could not be identity-inspected`,
      kind: "unknown" as const,
    });
  }
  return identity.processStartIdentity === reservation.registrarProcessStartIdentity
    ? Object.freeze({ kind: "live" as const })
    : Object.freeze({ kind: "absent" as const });
}

function cleanupBudget(shutdownTimeoutMs: number, description: string) {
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
    durationMs: timeoutMs,
    signal: controller.signal,
  });
}

function remainingTime(deadline: number) {
  return Math.max(0, deadline - Date.now());
}

async function listenerRefused(
  endpoint: ListenerEndpoint,
  deadline: number,
  signal: AbortSignal,
) {
  return new Promise<boolean>((resolveProbe) => {
    let settled = false;
    const socket = createConnection({ host: endpoint.host, port: endpoint.port });
    const settle = (refused: boolean) => {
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

async function waitForListenersToRefuse(
  entry: RegistryEntry,
  budget: ReturnType<typeof cleanupBudget>,
) {
  let pending = entry.listeners.map(listenerEndpoint);
  while (
    pending.length > 0
    && remainingTime(budget.deadline) > 0
    && !budget.signal.aborted
  ) {
    const probes = await Promise.all(pending.map(async (endpoint) => ({
      endpoint,
      refused: await listenerRefused(
        endpoint,
        budget.deadline,
        budget.signal,
      ),
    })));
    pending = probes.filter(({ refused }) => !refused).map(({ endpoint }) => endpoint);
    if (pending.length === 0) return [];
    if (remainingTime(budget.deadline) === 0 || budget.signal.aborted) break;
    await delay(
      Math.min(20, remainingTime(budget.deadline)),
      budget.signal,
    ).catch(() => undefined);
  }
  return pending.map((endpoint) => (
    `Registered listener remained occupied instead of refusing connections: ${endpoint.descriptor}`
  ));
}

async function waitForGroupsToExit(
  entries: readonly RegistryEntry[],
  deadline: number,
  signal: AbortSignal,
  maximumWaitMs: number,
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

function signalRegisteredGroups(
  entries: readonly RegistryEntry[],
  processSignal: NodeJS.Signals,
  dependencies: OwnedProcessDependencies,
  diagnostics: string[],
  deadline: number,
  abortSignal: AbortSignal,
  refusedPrefix = "",
) {
  const signalledGroups = new Set<number>();
  const refusedGroups = new Set<number>();
  for (const entry of entries) {
    if (remainingTime(deadline) === 0 || abortSignal.aborted) break;
    if (signalledGroups.has(entry.processGroupId)) continue;
    const status = matchingLiveEntry(
      entry,
      dependencies.processGroupHasOwnerToken,
    );
    if (status.kind === "mismatch") {
      diagnostics.push(`${refusedPrefix}${status.diagnostic}`);
      refusedGroups.add(entry.processGroupId);
    } else {
      if (status.kind === "live") {
        signalProcessGroup(entry.processGroupId, processSignal);
      }
      signalledGroups.add(entry.processGroupId);
    }
  }
  return refusedGroups;
}

function registeredEntryIdentityKey(entry: RegistryEntry) {
  return [
    entry.pid,
    entry.processGroupId,
    entry.processStartIdentity,
    entry.ownerToken,
  ].join("\0");
}

async function removeEntry(directory: string, entry: RegistryEntry) {
  try {
    await unlink(join(directory, `${entry.id}.json`));
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      throw error;
    }
  }
}

async function removeEntryArtifacts(directory: string, entry: RegistryEntry) {
  const names = await registryNames(directory);
  await Promise.all(names.filter((name) => (
    name === `${entry.id}.json` || name.startsWith(`.${entry.id}.`)
  )).map(async (name) => {
    await unlink(join(directory, name)).catch((error) => {
      if (errorCode(error) !== "ENOENT") throw error;
    });
  }));
}

async function closeRegistryTree(
  directory: string,
  rootEntry: RegistryEntry,
  shutdownTimeoutMs: number,
  dependencies: OwnedProcessDependencies = {},
  discoveredStartingGroups = new Map<string, OwnerTokenIdentityScan>(),
) {
  const budget = cleanupBudget(shutdownTimeoutMs, "Owned process cleanup");
  const diagnostics: string[] = [];
  const quarantinedEntries = new Set<string>();
  const protectedStartingReservationIds = new Set<string>();
  const waitForListenerClosure = dependencies.waitForListenersToRefuse
    ?? waitForListenersToRefuse;
  let stableEmptyScans = 0;
  // Reuse positive discovery for signalling only; removal requires a fresh scan.
  try {
    await writeFile(closingMarkerPath(directory, rootEntry.id), "closing", {
      flag: "wx",
    }).catch((error) => {
      if (errorCode(error) !== "EEXIST") throw error;
    });
    await dependencies.afterClosingMarker?.(budget.signal);
    if (budget.signal.aborted) {
      diagnostics.push(String(budget.signal.reason));
    }

    while (stableEmptyScans < 2 && !budget.signal.aborted) {
      const registry = await readRegistry(directory);
      diagnostics.push(...registry.diagnostics);
      const starting = await readStartingReservations(directory);
      diagnostics.push(...starting.diagnostics);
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
        const discovered = discoveredStartingGroups.get(reservation.id);
        discoveredStartingGroups.delete(reservation.id);
        const scan = discovered ?? (recordedRootIsLive
          ? { diagnostics: [], identities: [] }
          : scanOwnerToken(reservation.ownerToken));
        diagnostics.push(...scan.diagnostics);
        if (scan.diagnostics.length > 0) {
          protectedStartingReservationIds.add(reservation.id);
        }
        return [reservation.id, scan] as const;
      }));
      const startingEntries = new Map(starting.reservations.map((reservation) => [
        reservation.id,
        entriesFromStartingReservation(
          reservation,
          startingScans.get(reservation.id)!,
        ),
      ] as const));
      const registryIdentityKeys = new Set(
        registry.entries.map(registeredEntryIdentityKey),
      );
      const combinedEntries = [
        ...registry.entries,
        ...[...startingEntries.values()].flat().filter(
          (entry) => !registryIdentityKeys.has(registeredEntryIdentityKey(entry)),
        ),
      ];
      const entries = descendantEntries(rootEntry, combinedEntries);
      const registeredEntries = entries.filter((entry) => (
        registry.entries.some(({ id }) => id === entry.id)
        || startingEntries.has(entry.id)
      ));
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
        "Refused SIGTERM before ownership revalidation: ",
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
        "Refused SIGKILL before ownership revalidation: ",
      );
      const groupsExited = await waitForGroupsToExit(
        killEntries,
        budget.deadline,
        budget.signal,
        shutdownTimeoutMs,
      );
      if (!groupsExited && budget.signal.aborted) {
        diagnostics.push(String(budget.signal.reason));
      }
      const groupLiveness = new Map([...new Set(registeredEntries.map(
        (entry) => entry.processGroupId,
      ))].map((processGroupId) => [
        processGroupId,
        processGroupIsAlive(processGroupId),
      ]));
      const refusedProcessGroupIds = new Set([...termRefused, ...killRefused]);
      for (const entry of signalableEntries) {
        if (
          refusedProcessGroupIds.has(entry.processGroupId)
          && processGroupIsAlive(entry.processGroupId)
        ) {
          quarantinedEntries.add(registeredEntryIdentityKey(entry));
          protectedStartingReservationIds.add(entry.id);
        }
      }
      const listenerResults = await Promise.all(registeredEntries.map(
        async (entry) => groupLiveness.get(entry.processGroupId) === true
          ? []
          : waitForListenerClosure(entry, budget),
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
        if (startingEntries.has(entry.id)) continue;
        let temporaryPathFailed = false;
        for (const path of entry.temporaryPaths) {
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

      for (const reservation of starting.reservations) {
        if (!reservation.ownerPath.includes(rootEntry.id)) {
          continue;
        }
        const initialScan = startingScans.get(reservation.id)!;
        if (protectedStartingReservationIds.has(reservation.id)) continue;
        const recordedEntries = entriesFromStartingReservation(
          reservation,
          Object.freeze({ diagnostics: Object.freeze([]), identities: Object.freeze([]) }),
        );
        const recordedStatus = recordedEntries[0] === undefined
          ? Object.freeze({ kind: "absent" as const })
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
          discoveredStartingGroups.set(reservation.id, absenceScan);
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
        const listenerDiagnostics = await waitForListenerClosure(
          {
            ...reservation,
            pid: reservation.registrarPid,
            processGroupId: reservation.registrarPid,
            processStartIdentity: reservation.registrarProcessStartIdentity,
          },
          budget,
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
            "Owned process registry did not drain before its closing deadline",
          );
          break;
        }
        await new Promise<void>((resolveImmediate) => setImmediate(resolveImmediate));
      }
    }
  } finally {
    budget.dispose();
  }

  if (stableEmptyScans < 2) {
    diagnostics.push(
      "Owned process registry did not drain before its closing deadline",
    );
  }

  if (diagnostics.length > 0) {
    throw new OwnedProcessCleanupError([...new Set(diagnostics)]);
  }
}

const interruptManagedProcesses = new Set<OwnedProcess>();
const terminateManagedProcesses = new Set<OwnedProcess>();
const signalPolicyReleases = new Map<OwnedProcess, () => void>();
const observedFailedCleanups = new Set<OwnedProcess>();
const signalPolicyReservations = new Map<
  symbol,
  NonNullable<OwnedProcessOptions["processSignalHandling"]>
>();
let handlingSignal = false;

function reserveSignalPolicy(
  mode: NonNullable<OwnedProcessOptions["processSignalHandling"]>,
) {
  const activeMode = signalPolicyReservations.values().next().value as
    | NonNullable<OwnedProcessOptions["processSignalHandling"]>
    | undefined;
  if (activeMode !== undefined && activeMode !== mode) {
    throw new Error(
      `Owned process signal handling mode ${activeMode} is already active and cannot mix with ${mode}`,
    );
  }
  const reservation = Symbol(mode);
  signalPolicyReservations.set(reservation, mode);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    signalPolicyReservations.delete(reservation);
  };
}

const cleanupForSignal = (signal: NodeJS.Signals) => {
  if (handlingSignal) {
    return;
  }
  handlingSignal = true;
  const activeProcesses = signal === "SIGINT"
    ? interruptManagedProcesses
    : terminateManagedProcesses;
  void Promise.allSettled([...activeProcesses].reverse().map((owned) => owned.close()))
    .finally(() => {
      process.off("SIGINT", handleInterrupt);
      process.off("SIGTERM", handleTerminate);
      if (process.platform === "win32") {
        process.exit(signal === "SIGINT" ? 130 : 143);
      } else {
        process.kill(process.pid, signal);
      }
    });
};
const handleInterrupt = () => cleanupForSignal("SIGINT");
const handleTerminate = () => cleanupForSignal("SIGTERM");

function registerSignalHandlers(
  owned: OwnedProcess,
  mode: NonNullable<OwnedProcessOptions["processSignalHandling"]>,
  releaseSignalPolicy: () => void,
) {
  signalPolicyReleases.set(owned, releaseSignalPolicy);
  if (mode === "managed") {
    if (interruptManagedProcesses.size === 0) {
      process.on("SIGINT", handleInterrupt);
    }
    interruptManagedProcesses.add(owned);
  }
  if (mode !== "caller") {
    if (terminateManagedProcesses.size === 0) {
      process.on("SIGTERM", handleTerminate);
    }
    terminateManagedProcesses.add(owned);
  }
}

function unregisterActiveProcess(owned: OwnedProcess) {
  interruptManagedProcesses.delete(owned);
  terminateManagedProcesses.delete(owned);
  signalPolicyReleases.get(owned)?.();
  signalPolicyReleases.delete(owned);
  if (!handlingSignal) {
    if (interruptManagedProcesses.size === 0) {
      process.off("SIGINT", handleInterrupt);
    }
    if (terminateManagedProcesses.size === 0) {
      process.off("SIGTERM", handleTerminate);
    }
  }
}

function signalPolicyReleaseIsRegistered(releaseSignalPolicy: () => void) {
  return [...signalPolicyReleases.values()].includes(releaseSignalPolicy);
}

function unrefDelay(milliseconds: number) {
  return new Promise<void>((resolveDelay) => {
    const timeout = setTimeout(resolveDelay, milliseconds);
    timeout.unref();
  });
}

async function exactOwnedSubtreeAbsence(
  directory: string,
  rootEntry: RegistryEntry,
) {
  const [registry, starting, names] = await Promise.all([
    readRegistry(directory),
    readStartingReservations(directory),
    registryNames(directory),
  ]);
  if (
    registry.diagnostics.length > 0
    || starting.diagnostics.length > 0
    || names.some((name) => name.endsWith(".tmp"))
  ) {
    return false;
  }
  const reservations = starting.reservations.filter(
    (reservation) => reservation.ownerPath.includes(rootEntry.id),
  );
  const startingEntries = reservations.flatMap((reservation) => (
    entriesFromStartingReservation(
      reservation,
      Object.freeze({ diagnostics: Object.freeze([]), identities: Object.freeze([]) }),
    )
  ));
  const entries = descendantEntries(
    rootEntry,
    [...registry.entries, ...startingEntries],
  );
  try {
    if (entries.some((entry) => processGroupIsAlive(entry.processGroupId))) {
      return false;
    }
  } catch {
    return false;
  }
  const ownerTokens = new Set([
    rootEntry.ownerToken,
    ...entries.map((entry) => entry.ownerToken),
    ...reservations.map((reservation) => reservation.ownerToken),
  ]);
  return [...ownerTokens].every((ownerToken) => {
    const scan = processIdentitiesWithOwnerToken(ownerToken);
    return scan.diagnostics.length === 0 && scan.identities.length === 0;
  });
}

function observeFailedCleanupUntilAbsent(
  owned: OwnedProcess,
  directory: string,
  rootEntry: () => RegistryEntry | undefined,
  exited: Promise<OwnedProcessExit>,
) {
  if (observedFailedCleanups.has(owned)) return;
  observedFailedCleanups.add(owned);
  void (async () => {
    await exited;
    while (signalPolicyReleases.has(owned)) {
      await owned.close().catch(() => undefined);
      if (!signalPolicyReleases.has(owned)) return;
      const retainedRootEntry = rootEntry();
      if (
        retainedRootEntry !== undefined
        && await exactOwnedSubtreeAbsence(directory, retainedRootEntry)
      ) {
        await owned.close().catch(() => undefined);
        if (!signalPolicyReleases.has(owned)) return;
        if (!await exactOwnedSubtreeAbsence(directory, retainedRootEntry)) {
          await unrefDelay(50);
          continue;
        }
        unregisterActiveProcess(owned);
        return;
      }
      await unrefDelay(50);
    }
  })().finally(() => {
    observedFailedCleanups.delete(owned);
  });
}

function replaceActiveProcess(previous: OwnedProcess, replacement: OwnedProcess) {
  const releaseSignalPolicy = signalPolicyReleases.get(previous);
  const handlesInterrupt = interruptManagedProcesses.delete(previous);
  const handlesTerminate = terminateManagedProcesses.delete(previous);
  signalPolicyReleases.delete(previous);
  if (handlesInterrupt) interruptManagedProcesses.add(replacement);
  if (handlesTerminate) terminateManagedProcesses.add(replacement);
  if (releaseSignalPolicy !== undefined) {
    signalPolicyReleases.set(replacement, releaseSignalPolicy);
  }
}

function observeExit(child: ChildProcessWithoutNullStreams) {
  return new Promise<OwnedProcessExit>((resolveExit) => {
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
  pid: number,
  processGroupId: number,
  exited: Promise<OwnedProcessExit>,
  shutdownTimeoutMs: number,
  witness: () => ReturnType<typeof matchingLiveEntry>,
) {
  const termStatus = witness();
  if (termStatus.kind === "mismatch") {
    throw new Error(`Refused SIGTERM before ownership revalidation: ${termStatus.diagnostic}`);
  }
  if (termStatus.kind === "live") {
    signalProcessGroup(processGroupId, "SIGTERM");
    await Promise.race([exited.then(() => undefined), delay(shutdownTimeoutMs)]);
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
      await Promise.race([exited.then(() => undefined), delay(shutdownTimeoutMs)]);
    }
  }
  if (processIsAlive(pid) || processGroupIsAlive(processGroupId)) {
    throw new Error(
      `PID ${pid} / PGID ${processGroupId} remained alive after initialization cleanup`,
    );
  }
}

export async function startOwnedProcess(
  options: OwnedProcessOptions,
  dependencies: OwnedProcessDependencies = {},
): Promise<OwnedProcess> {
  if (
    options.processSignalHandling !== undefined
    && options.processSignalHandling !== "caller"
    && options.processSignalHandling !== "caller-sigint"
    && options.processSignalHandling !== "managed"
  ) {
    throw new TypeError(
      "Owned process processSignalHandling must be caller, caller-sigint, or managed",
    );
  }
  const processSignalHandling = options.processSignalHandling ?? "managed";
  const releaseSignalPolicy = reserveSignalPolicy(processSignalHandling);
  try {
    return await startOwnedProcessWithSignalPolicy(
      options,
      dependencies,
      processSignalHandling,
      releaseSignalPolicy,
    );
  } catch (error) {
    if (!signalPolicyReleaseIsRegistered(releaseSignalPolicy)) {
      releaseSignalPolicy();
    }
    throw error;
  }
}

async function startOwnedProcessWithSignalPolicy(
  options: OwnedProcessOptions,
  dependencies: OwnedProcessDependencies,
  processSignalHandling: NonNullable<
    OwnedProcessOptions["processSignalHandling"]
  >,
  releaseSignalPolicy: () => void,
): Promise<OwnedProcess> {
  const cwd = resolve(
    options.cwd instanceof URL ? fileURLToPath(options.cwd) : options.cwd,
  );
  const outputLimitBytes = options.outputLimitBytes ?? DEFAULT_OUTPUT_LIMIT_BYTES;
  if (!Number.isSafeInteger(outputLimitBytes) || outputLimitBytes < 1) {
    throw new TypeError("Owned process outputLimitBytes must be a positive integer");
  }
  const shutdownTimeoutMs =
    options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  if (!Number.isSafeInteger(shutdownTimeoutMs) || shutdownTimeoutMs < 1) {
    throw new TypeError("Owned process shutdownTimeoutMs must be a positive integer");
  }
  const temporaryPaths = (options.temporaryPaths ?? []).map(safeTemporaryPath);
  const inheritedEnvironment = {
    ...(options.environment ?? process.env),
  };
  let registryDirectory = inheritedEnvironment[OWNED_PROCESS_REGISTRY_ENV];
  const ownsRegistry = registryDirectory === undefined;
  try {
    if (registryDirectory === undefined) {
      registryDirectory = await mkdtemp(join(tmpdir(), "reserbase-process-registry-"));
    } else if (!isAbsolute(registryDirectory)) {
      throw new TypeError("The owned process registry path must be absolute");
    }
  } catch (error) {
    const primaryError = error instanceof Error ? error : new Error(String(error));
    if (temporaryPaths.length > 0) {
      attachOwnedProcessCleanupDiagnostics(
        primaryError,
        new OwnedProcessCleanupError([
          "Temporary paths retained because cleanup scope validation did not complete",
        ]),
      );
    }
    return failAfterNoChildCleanup(
      primaryError,
      [],
      registryDirectory,
      ownsRegistry,
    );
  }
  try {
    await assertTemporaryPathsDoNotOverlapRegistry(
      temporaryPaths,
      registryDirectory,
    );
  } catch (error) {
    return failAfterNoChildCleanup(
      error,
      [],
      registryDirectory,
      ownsRegistry,
    );
  }
  try {
    await assertTemporaryPathsDoNotContainTemporaryRoot(temporaryPaths);
  } catch (error) {
    return failAfterNoChildCleanup(
      error,
      [],
      registryDirectory,
      ownsRegistry,
    );
  }
  let listeners: string[];
  try {
    listeners = (options.listenerPaths ?? []).map((descriptor) => (
      listenerEndpoint(descriptor).descriptor
    ));
  } catch (error) {
    return failAfterNoChildCleanup(
      error,
      temporaryPaths,
      registryDirectory,
      ownsRegistry,
    );
  }
  const entryId = randomUUID();
  const parentId = inheritedEnvironment[OWNED_PROCESS_PARENT_ENV] ?? null;
  let parentOwnerPath: string[];
  try {
    parentOwnerPath = inheritedOwnerPath(inheritedEnvironment, parentId);
  } catch (error) {
    return failAfterNoChildCleanup(
      error,
      temporaryPaths,
      registryDirectory,
      ownsRegistry,
    );
  }
  const treeRootId = inheritedEnvironment[OWNED_PROCESS_TREE_ROOT_ENV]
    ?? parentOwnerPath[0]
    ?? entryId;
  if (parentOwnerPath.length > 0 && parentOwnerPath[0] !== treeRootId) {
    return failAfterNoChildCleanup(
      new TypeError("The owned process tree-root environment is invalid"),
      temporaryPaths,
      registryDirectory,
      ownsRegistry,
    );
  }
  const ownerPath = Object.freeze([...parentOwnerPath, entryId]);
  try {
    await mkdir(registryDirectory, { recursive: true });
    await assertRegistryTreeOpen(registryDirectory, parentOwnerPath);
  } catch (error) {
    return failAfterNoChildCleanup(
      error,
      temporaryPaths,
      registryDirectory,
      ownsRegistry,
    );
  }
  const startingPath = startingMarkerPath(registryDirectory, entryId);
  const registrarIdentity = inspectProcess(process.pid);
  if (registrarIdentity === undefined) {
    return failAfterNoChildCleanup(
      new Error("Owned process registrar identity could not be reserved"),
      temporaryPaths,
      registryDirectory,
      ownsRegistry,
    );
  }
  const startingReservationBase: StartingReservation = Object.freeze({
    command: [options.command, ...(options.args ?? [])].join(" "),
    cwd,
    id: entryId,
    listeners: Object.freeze(listeners),
    ownerPath,
    ownerToken: entryId,
    parentId,
    registeredAt: Date.now(),
    registrarPid: process.pid,
    registrarProcessStartIdentity: registrarIdentity.processStartIdentity,
    temporaryPaths: Object.freeze(temporaryPaths),
    treeRootId,
  });
  try {
    await writeStartingReservation(registryDirectory, startingReservationBase);
  } catch (error) {
    return failAfterNoChildCleanup(
      error,
      temporaryPaths,
      registryDirectory,
      ownsRegistry,
    );
  }
  try {
    await assertRegistryTreeOpen(registryDirectory, parentOwnerPath);
  } catch (error) {
    await unlink(startingPath).catch(() => undefined);
    return failAfterNoChildCleanup(
      error,
      temporaryPaths,
      registryDirectory,
      ownsRegistry,
    );
  }
  const childEnvironment = normalizedEnvironment({
    ...inheritedEnvironment,
    [OWNED_PROCESS_PARENT_ENV]: entryId,
    [OWNED_PROCESS_REGISTRY_ENV]: registryDirectory,
    [OWNED_PROCESS_TOKEN_ENV]: entryId,
    [OWNED_PROCESS_TREE_ROOT_ENV]: treeRootId,
    [OWNED_PROCESS_ANCESTRY_ENV]: JSON.stringify(ownerPath),
  });
  const stdout = new BoundedOutput(outputLimitBytes);
  const stderr = new BoundedOutput(outputLimitBytes);
  let child: ChildProcessWithoutNullStreams | undefined;
  let exited: Promise<OwnedProcessExit> | undefined;
  let pid: number | undefined;
  let rootEntry: RegistryEntry | undefined;
  const initialStartingGroups = new Map<string, OwnerTokenIdentityScan>();
  const resolveInitializationRootEntry = async () => {
    if (rootEntry !== undefined) return rootEntry;
    if (pid === undefined) {
      throw new OwnedProcessCleanupError([
        "Owned process initialization had not published a PID before cleanup",
      ]);
    }
    const scanOwnerToken = dependencies.processIdentitiesWithOwnerToken
      ?? processIdentitiesWithOwnerToken;
    const scan = scanOwnerToken(entryId);
    if (scan.diagnostics.length > 0) {
      throw new OwnedProcessCleanupError(scan.diagnostics);
    }
    if (scan.identities.length > 0) initialStartingGroups.set(entryId, scan);
    const identity = scan.identities.find((candidate) => candidate.pid === pid)
      ?? scan.identities[0];
    if (identity === undefined && processIsAlive(pid)) {
      throw new OwnedProcessCleanupError([
        `Live PID ${pid} was absent from a successful owner-token process scan`,
      ]);
    }
    const cleanupReservation: StartingReservation = Object.freeze({
      ...startingReservationBase,
      pid: identity?.pid ?? pid,
      processGroupId: identity?.processGroupId ?? pid,
      processStartIdentity: identity?.processStartIdentity ?? "absent",
    });
    rootEntry = cleanupReservation as RegistryEntry;
    writeStartingReservationSync(registryDirectory, cleanupReservation);
    return rootEntry;
  };
  const initializationProofRootEntry = () => rootEntry ?? (pid === undefined
    ? undefined
    : Object.freeze({
        ...startingReservationBase,
        pid,
        processGroupId: pid,
        processStartIdentity: "unregistered",
      }) as RegistryEntry);
  let guardianClosePromise: Promise<void> | undefined;
  const initializationGuardian: OwnedProcess = Object.freeze({
    get pid() {
      return pid ?? 0;
    },
    get processGroupId() {
      return rootEntry?.processGroupId ?? pid ?? 0;
    },
    get stderr() {
      return stderr.value();
    },
    get stdout() {
      return stdout.value();
    },
    close() {
      if (guardianClosePromise === undefined) {
        const attempt = (async () => {
          const cleanupRootEntry = await resolveInitializationRootEntry();
          await closeRegistryTree(
            registryDirectory,
            cleanupRootEntry,
            shutdownTimeoutMs,
            dependencies,
            initialStartingGroups,
          );
          if (exited === undefined) {
            throw new OwnedProcessCleanupError([
              "Owned process initialization had not published exit observation before cleanup",
            ]);
          }
          await exited;
          await removeEntryArtifacts(registryDirectory, cleanupRootEntry);
          await unlink(closingMarkerPath(registryDirectory, cleanupRootEntry.id)).catch(
            (unlinkError) => {
              if (errorCode(unlinkError) !== "ENOENT") throw unlinkError;
            },
          );
          await unlink(startingPath).catch((unlinkError) => {
            if (errorCode(unlinkError) !== "ENOENT") throw unlinkError;
          });
          if (ownsRegistry) {
            await removeCompletelyDrainedRegistry(registryDirectory);
          }
          unregisterActiveProcess(initializationGuardian);
        })();
        guardianClosePromise = attempt;
        void attempt.catch(() => {
          if (guardianClosePromise === attempt) guardianClosePromise = undefined;
          if (exited !== undefined) {
            observeFailedCleanupUntilAbsent(
              initializationGuardian,
              registryDirectory,
              initializationProofRootEntry,
              exited,
            );
          }
        });
      }
      return guardianClosePromise;
    },
    waitForExit() {
      return exited ?? Promise.resolve({
        code: null,
        error: new Error("Owned process initialization has not spawned"),
        signal: null,
      });
    },
    async waitUntilReady() {
      throw new Error("Owned process registration has not committed");
    },
  });
  dependencies.observeInitializationOwner?.(initializationGuardian);
  registerSignalHandlers(
    initializationGuardian,
    processSignalHandling,
    releaseSignalPolicy,
  );
  try {
    child = spawn(options.command, [...(options.args ?? [])], {
      cwd,
      detached: process.platform !== "win32",
      env: childEnvironment,
      shell: false,
      stdio: "pipe",
    });
  } catch (error) {
    unregisterActiveProcess(initializationGuardian);
    await unlink(startingPath).catch(() => undefined);
    return failAfterNoChildCleanup(
      error,
      temporaryPaths,
      registryDirectory,
      ownsRegistry,
    );
  }
  child.stdout.on("data", (chunk: Buffer) => stdout.append(chunk));
  child.stderr.on("data", (chunk: Buffer) => stderr.append(chunk));
  exited = observeExit(child);
  pid = child.pid;
  if (pid === undefined) {
    const outcome = await Promise.race([
      exited,
      delay(shutdownTimeoutMs).then(() => ({
        code: null,
        signal: null,
      } as OwnedProcessExit)),
    ]);
    unregisterActiveProcess(initializationGuardian);
    await unlink(startingPath).catch(() => undefined);
    return failAfterNoChildCleanup(
      outcome.error ?? new Error(`Owned command could not start: ${options.command}`),
      temporaryPaths,
      registryDirectory,
      ownsRegistry,
    );
  }
  try {
    const identity = (dependencies.inspectProcess ?? inspectProcess)(pid);
    if (identity === undefined) {
      throw new Error(
        `Owned command process identity could not be registered: ${options.command}`,
      );
    }
    rootEntry = Object.freeze({
      command: [options.command, ...(options.args ?? [])].join(" "),
      cwd,
      id: entryId,
      listeners: Object.freeze(listeners),
      ownerPath,
      ownerToken: entryId,
      parentId,
      pid,
      processGroupId: identity.processGroupId,
      processStartIdentity: identity.processStartIdentity,
      registeredAt: Date.now(),
      temporaryPaths: Object.freeze(temporaryPaths),
      treeRootId,
    });
    writeStartingReservationSync(registryDirectory, Object.freeze({
      ...startingReservationBase,
      pid: rootEntry.pid,
      processGroupId: rootEntry.processGroupId,
      processStartIdentity: rootEntry.processStartIdentity,
    }));
    await dependencies.beforeRegistryCommit?.(rootEntry);
    await (dependencies.writeRegistryEntry ?? writeRegistryEntry)(
      registryDirectory,
      rootEntry,
    );
    await assertRegistryTreeOpen(registryDirectory, parentOwnerPath);
  } catch (error) {
    let cleanupError: unknown;
    try {
      await initializationGuardian.close();
    } catch (caughtCleanupError) {
      cleanupError = caughtCleanupError;
    }
    const primaryError = error instanceof Error ? error : new Error(String(error));
    if (cleanupError !== undefined) {
      attachOwnedProcessCleanupDiagnostics(primaryError, cleanupError);
    }
    throw primaryError;
  }
  await unlink(startingPath).catch(() => undefined);
  if (rootEntry === undefined) {
    throw new Error("Owned process registry initialization did not complete");
  }
  const committedRootEntry = rootEntry;

  let closePromise: Promise<void> | undefined;
  let latestExit: OwnedProcessExit | undefined;
  void exited.then((outcome) => {
    latestExit = outcome;
  });

  const owned: OwnedProcess = Object.freeze({
    pid,
    processGroupId: committedRootEntry.processGroupId,
    get stderr() {
      return stderr.value();
    },
    get stdout() {
      return stdout.value();
    },
    close() {
      if (closePromise === undefined) {
        const attempt = (async () => {
          await closeRegistryTree(
            registryDirectory,
            committedRootEntry,
            shutdownTimeoutMs,
            dependencies,
          );
          await exited;
          if (ownsRegistry) {
            await removeCompletelyDrainedRegistry(registryDirectory);
          }
          unregisterActiveProcess(owned);
        })();
        closePromise = attempt;
        void attempt.catch(() => {
          if (closePromise === attempt) closePromise = undefined;
          observeFailedCleanupUntilAbsent(
            owned,
            registryDirectory,
            () => committedRootEntry,
            exited,
          );
        });
      }
      return closePromise;
    },
    waitForExit() {
      return exited;
    },
    async waitUntilReady(
      condition: (signal: AbortSignal) => boolean | Promise<boolean>,
      readinessOptions: OwnedProcessReadinessOptions,
    ) {
      const controller = new AbortController();
      const timeoutError = new Error(
        `Owned process readiness timed out after ${readinessOptions.timeoutMs}ms (${readinessOptions.description})`,
      );
      const timeout = setTimeout(
        () => controller.abort(timeoutError),
        readinessOptions.timeoutMs,
      );
      timeout.unref();
      const abort = () => controller.abort(readinessOptions.signal?.reason);
      readinessOptions.signal?.addEventListener("abort", abort, { once: true });
      if (readinessOptions.signal?.aborted === true) {
        abort();
      }
      const aborted = controller.signal.aborted
        ? Promise.resolve({ kind: "abort" as const })
        : new Promise<{ kind: "abort" }>((resolveAbort) => {
            controller.signal.addEventListener(
              "abort",
              () => resolveAbort({ kind: "abort" }),
              { once: true },
            );
          });
      try {
        if (controller.signal.aborted) {
          throw controller.signal.reason;
        }
        while (true) {
          if (latestExit !== undefined) {
            throw new Error(
              `Owned process exited before readiness with code ${String(latestExit.code)} and signal ${String(latestExit.signal)}`,
            );
          }
          const outcome = await Promise.race([
            Promise.resolve(condition(controller.signal)).then(
              (ready) => ({ kind: "condition" as const, ready }),
            ),
            exited.then((exit) => ({ kind: "exit" as const, exit })),
            aborted,
          ]);
          if (outcome.kind === "abort") {
            throw controller.signal.reason;
          }
          if (outcome.kind === "exit") {
            throw new Error(
              `Owned process exited before readiness with code ${String(outcome.exit.code)} and signal ${String(outcome.exit.signal)}`,
            );
          }
          if (outcome.ready) {
            return;
          }
          await delay(
            readinessOptions.pollIntervalMs
              ?? DEFAULT_READINESS_POLL_INTERVAL_MS,
            controller.signal,
          );
        }
      } finally {
        clearTimeout(timeout);
        readinessOptions.signal?.removeEventListener("abort", abort);
      }
    },
  });
  replaceActiveProcess(initializationGuardian, owned);
  return owned;
}

export function attachOwnedProcessCleanupDiagnostics(
  primaryError: Error,
  cleanupError: unknown,
) {
  const diagnostics = cleanupError instanceof OwnedProcessCleanupError
    ? cleanupError.diagnostics
    : [cleanupError instanceof Error ? cleanupError.message : String(cleanupError)];
  const existing = "cleanupDiagnostics" in primaryError
    && Array.isArray(primaryError.cleanupDiagnostics)
    ? primaryError.cleanupDiagnostics.filter(
        (diagnostic): diagnostic is string => typeof diagnostic === "string",
      )
    : [];
  Object.defineProperty(primaryError, "cleanupDiagnostics", {
    configurable: true,
    enumerable: true,
    value: Object.freeze([...new Set([...existing, ...diagnostics])]),
  });
  return primaryError;
}

export async function usingCleanup<T>(
  run: () => Promise<T>,
  cleanups: readonly (() => void | Promise<void>)[],
) {
  let primaryError: Error | undefined;
  let result: T | undefined;
  try {
    result = await run();
  } catch (error) {
    primaryError = error instanceof Error ? error : new Error(String(error));
  }

  const cleanupDiagnostics: string[] = [];
  for (const cleanup of cleanups) {
    try {
      await cleanup();
    } catch (error) {
      cleanupDiagnostics.push(...(
        error instanceof OwnedProcessCleanupError
          ? error.diagnostics
          : [error instanceof Error ? error.message : String(error)]
      ));
    }
  }

  if (primaryError !== undefined) {
    if (cleanupDiagnostics.length > 0) {
      attachOwnedProcessCleanupDiagnostics(
        primaryError,
        new OwnedProcessCleanupError(cleanupDiagnostics),
      );
    }
    throw primaryError;
  }
  if (cleanupDiagnostics.length > 0) {
    throw new OwnedProcessCleanupError([...new Set(cleanupDiagnostics)]);
  }
  return result as T;
}

export async function withOwnedProcess<T>(
  options: OwnedProcessOptions,
  run: (owned: OwnedProcess) => Promise<T>,
) {
  const owned = await startOwnedProcess(options);
  return usingOwnedProcess(owned, run);
}

export async function usingOwnedProcess<T>(
  owned: OwnedProcess,
  run: (owned: OwnedProcess) => Promise<T>,
) {
  return usingCleanup(() => run(owned), [() => owned.close()]);
}
