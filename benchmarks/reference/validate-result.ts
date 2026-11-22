import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

export const BENCHMARK_CONFIG = {
  warmupGroups: 8,
  measuredGroups: 30,
  periodMs: 2000,
  readsPerGroup: 190,
  writesPerGroup: 10,
  writeOffsetMs: 900,
} as const;

export type BenchmarkEngine = "postgres" | "mysql";
type BenchmarkPhase = "warmup" | "measured";
type BenchmarkVariant = "room" | "museum";
type BenchmarkOperation = "availability" | "list" | "booking";

export interface BenchmarkSample {
  seq: number;
  phase: BenchmarkPhase;
  variant: BenchmarkVariant;
  routeVariant: BenchmarkVariant;
  group: number;
  operation: BenchmarkOperation;
  targetKey: string;
  occurrenceId?: string | null;
  scheduledOffsetMs: number;
  dispatchOffsetMs: number;
  completedOffsetMs: number;
  status: number;
  errorCode?: string;
  bookingId?: string;
}

export interface BenchmarkGroup {
  group: number;
  phase: BenchmarkPhase;
  variant: BenchmarkVariant;
  targetKey: string;
  occurrenceId: string | null;
  counter: number | null;
  capacity: number;
  allocatedQuantity: number;
  activeQuantity: number;
  confirmedBookingIds: string[];
}

interface ObservedContainer {
  id: string;
  image: string;
  cpus: number;
  memoryBytes: number;
  peakMemoryBytes: number;
  oomEvents: number;
  oomKilled: boolean;
  memoryEvents: { oom: number; oom_kill: number };
}

export interface BenchmarkEnvironment {
  app: ObservedContainer & { processCount: number; production: boolean; node: string; abi: string; next: string; entrypoint: string };
  database: ObservedContainer & { engine: BenchmarkEngine; version: string };
  startedAt: string;
  endedAt: string;
  host: {
    platform: string; arch: string; cpu: string; cpuCount: number; memoryBytes: number;
    docker: { cpus: number; memoryBytes: number; cgroupVersion: string | number; version: string; architecture: string };
  };
  dataset: { anchorDate: string; counts: Record<string, number> };
  pool: { size: number; warmupVerified: boolean; observedSessions: number };
  settings: Record<string, unknown>;
  source: { commit: string; digest: string };
  cleanup: { appRemoved: boolean; databaseRemoved: boolean; networkRemoved: boolean; volumesRemoved: boolean; closedPorts: number[] };
}

export interface BenchmarkInput {
  formatVersion: 1;
  engine: BenchmarkEngine;
  config: { [key in keyof typeof BENCHMARK_CONFIG]: number };
  environment: BenchmarkEnvironment;
  elapsedMs: number;
  samples: BenchmarkSample[];
  groups: BenchmarkGroup[];
}

const memoryBytes = 2 * 1024 ** 3;
const schedulingToleranceMs = 1;
const maximumDispatchLagMs = 1000;
const maximumBurstSpreadMs = 25;
const maximumReadStarvationMs = 1000;

function verifyResources({ engine, environment }: BenchmarkInput) {
  const { app, database, dataset, pool, settings, source, cleanup, host, startedAt, endedAt } = environment;
  for (const [container, cpus] of [[app, 2], [database, 1]] as const) {
    assert(/^[0-9a-f]{64}$/u.test(container.id) && /^sha256:[0-9a-f]{64}$/u.test(container.image),
      "Container identity and image evidence are missing");
    assert(container.cpus === cpus && container.memoryBytes === memoryBytes,
      "Observed CPU or memory resource limits do not match the reference environment");
    assert(Number.isSafeInteger(container.peakMemoryBytes) && container.peakMemoryBytes > 0
      && container.peakMemoryBytes <= memoryBytes, "Container memory peak is missing or invalid");
    assert(container.oomEvents === 0 && container.oomKilled === false
      && container.memoryEvents.oom === 0 && container.memoryEvents.oom_kill === 0,
      "An OOM event invalidates the benchmark");
  }
  assert(app.id !== database.id && app.processCount === 1 && app.production === true,
    "One production application process is required");
  assert(/^v\d+\.\d+\.\d+$/u.test(app.node) && /^\d+$/u.test(app.abi) && /^\d+\.\d+\.\d+/u.test(app.next)
    && typeof app.entrypoint === "string" && app.entrypoint.length > 0, "Production runtime and entrypoint are required");
  assert(database.engine === engine && typeof database.version === "string" && database.version.trim(),
    "Observed database engine and version are required");
  assert(pool.size === 10 && Number.isSafeInteger(pool.observedSessions) && pool.observedSessions > 0
    && pool.observedSessions <= pool.size && pool.warmupVerified === true,
    "The production pool must be configured and warmed");
  assert(/^\d{4}-\d{2}-\d{2}$/u.test(dataset.anchorDate) && Object.keys(dataset.counts).length > 0
    && Object.values(dataset.counts).every((count) => Number.isSafeInteger(count) && count >= 0)
    && Object.keys(settings).length > 0, "Dataset and database settings are required");
  assert(Number.isFinite(Date.parse(startedAt)) && Date.parse(endedAt) > Date.parse(startedAt), "Environment timings are required");
  assert(String(host.docker.cgroupVersion) === "2" && host.docker.cpus >= 2 && host.docker.memoryBytes > 0
    && host.docker.version && host.docker.architecture && host.platform && host.arch && host.cpu
    && host.cpuCount >= 2 && host.memoryBytes > 0, "Observed Linux cgroup and host environment are required");
  assert(/^[0-9a-f]{40}$/u.test(source.commit) && /^[0-9a-f]{64}$/u.test(source.digest), "Source provenance is required");
  assert(cleanup.appRemoved === true && cleanup.databaseRemoved === true && cleanup.networkRemoved === true
    && cleanup.volumesRemoved === true && cleanup.closedPorts.length === 2 && new Set(cleanup.closedPorts).size === 2
    && cleanup.closedPorts.every((port) => Number.isSafeInteger(port) && port > 0 && port <= 65535),
    "Owned benchmark resources must be removed");
}

function expectedReadOffset(index: number) {
  return index < 90 ? index * 1000 / 90 : 1000 + (index - 90) * 10;
}

function withinSchedule(actual: number, expected: number) {
  return Math.abs(actual - expected) <= schedulingToleranceMs;
}

function applicationSamples(samples: BenchmarkSample[]) {
  const { warmupGroups, measuredGroups, readsPerGroup, writesPerGroup } = BENCHMARK_CONFIG;
  const count = (warmupGroups + measuredGroups) * (readsPerGroup + writesPerGroup);
  assert(samples.length === count, "Sample count does not match the complete offered schedule");
  const byGroup = Array.from({ length: warmupGroups + measuredGroups }, () => [] as BenchmarkSample[]);
  const handled = new Set<number>();
  for (const row of samples) {
    assert(Number.isSafeInteger(row.seq) && row.seq >= 0 && row.seq < count && !handled.has(row.seq),
      "Sample sequence is missing or duplicated");
    handled.add(row.seq);
    const group = byGroup[row.group];
    assert(Number.isSafeInteger(row.group) && group !== undefined, "Sample group is not part of the schedule");
    assert(row.phase === (row.group < warmupGroups ? "warmup" : "measured"), "Sample phase did not match its group");
    assert(row.variant === (row.group % 2 === 0 ? "room" : "museum"), "Hot inventory must alternate across the two examples");
    assert(row.routeVariant === "room" || row.routeVariant === "museum", "Unknown public route variant");
    assert(["availability", "list", "booking"].includes(row.operation), "Unrecognized public operation");
    assert(typeof row.targetKey === "string" && row.targetKey.length > 0, "Missing public request target");
    assert(Number.isInteger(row.status) && (row.status === 0 || (row.status >= 100 && row.status <= 599)),
      "Invalid sample HTTP status");
    assert(Number.isFinite(row.scheduledOffsetMs) && Number.isFinite(row.dispatchOffsetMs)
      && Number.isFinite(row.completedOffsetMs) && row.completedOffsetMs >= row.dispatchOffsetMs,
    "Invalid sample timing");
    const lag = row.dispatchOffsetMs - row.scheduledOffsetMs;
    assert(lag >= -schedulingToleranceMs && lag <= maximumDispatchLagMs,
      "Dispatch timing did not follow the offered schedule");
    group.push(row);
  }
  return byGroup;
}

function verifyGroups(samples: BenchmarkSample[][], groups: BenchmarkGroup[]) {
  const { periodMs, readsPerGroup, writesPerGroup, writeOffsetMs } = BENCHMARK_CONFIG;
  assert(groups.length === samples.length, "Each burst requires independent committed-state evidence");
  const targetKeys = new Set<string>();
  const occurrences = new Set<string>();
  const bookingIds = new Set<string>();
  const readTargets = new Map<BenchmarkVariant, string>();
  const stateByGroup = new Map(groups.map((group) => [group.group, group]));
  const contention: Array<{ start: number; end: number }> = [];
  for (const [index, rows] of samples.entries()) {
    const reads = rows.filter(({ operation }) => operation !== "booking")
      .sort((a, b) => a.scheduledOffsetMs - b.scheduledOffsetMs);
    const writes = rows.filter(({ operation }) => operation === "booking");
    assert(reads.length === readsPerGroup && writes.length === writesPerGroup, "Read and write counts differ from the offered schedule");
    const groupStart = index * periodMs;
    assert(reads.every((row, read) => withinSchedule(row.scheduledOffsetMs, groupStart + expectedReadOffset(read))),
      "Reads were not offered at the reference rate");
    assert(writes.every((row) => withinSchedule(row.scheduledOffsetMs, groupStart + writeOffsetMs)),
      "Writes were not offered as one ten-request burst");
    const firstSecond = rows.filter((row) => row.scheduledOffsetMs >= groupStart && row.scheduledOffsetMs < groupStart + 1000);
    const secondSecond = rows.filter((row) => row.scheduledOffsetMs >= groupStart + 1000 && row.scheduledOffsetMs < groupStart + periodMs);
    assert(firstSecond.length === 100 && secondSecond.length === 100, "The offered schedule must cap each second at 100 requests");
    for (const [readIndex, read] of reads.entries()) {
      assert(read.routeVariant === (readIndex % 2 === 0 ? "room" : "museum"), "Unrelated read variants must alternate");
      const existing = readTargets.get(read.routeVariant);
      assert(existing === undefined || existing === read.targetKey, "Unrelated read target changed during measurement");
      readTargets.set(read.routeVariant, read.targetKey);
    }
    const first = Math.min(...writes.map((row) => row.dispatchOffsetMs));
    const last = Math.max(...writes.map((row) => row.dispatchOffsetMs));
    assert(last - first <= maximumBurstSpreadMs && last <= Math.min(...writes.map((row) => row.completedOffsetMs)),
      "Ten booking attempts must overlap concurrently");
    contention.push({ start: first, end: Math.max(...writes.map((row) => row.completedOffsetMs)) });

    const state = stateByGroup.get(index);
    const sample = writes[0]!;
    assert(state && state.phase === sample.phase && state.variant === sample.variant
      && typeof state.targetKey === "string" && state.targetKey.length > 0 && !targetKeys.has(state.targetKey),
    "Committed-state evidence must cover every distinct finite inventory target");
    targetKeys.add(state.targetKey);
    assert(state.capacity === 1 && state.allocatedQuantity === 1 && state.activeQuantity === 1 && state.confirmedBookingIds.length === 1,
      "Committed inventory capacity was oversold or did not match the successful booking");
    if (state.variant === "museum") {
      assert(state.counter === 1 && typeof state.occurrenceId === "string" && state.occurrenceId.length > 0
        && !occurrences.has(state.occurrenceId), "Museum occurrence counters must match distinct finite inventory");
      occurrences.add(state.occurrenceId);
    } else {
      assert(state.occurrenceId === null && state.counter === null, "Meeting-room proof must use its committed resource allocation");
    }
    assert(writes.every((row) => row.routeVariant === state.variant && row.targetKey === state.targetKey
      && (row.occurrenceId ?? null) === state.occurrenceId),
      "Booking attempts did not target the observed inventory");
    const successes = writes.filter(({ status, bookingId, errorCode }) => status === 201 && typeof bookingId === "string" && errorCode === undefined);
    const confirmed = state.confirmedBookingIds[0]!;
    assert(typeof confirmed === "string" && confirmed.length > 0 && successes.length === 1
      && successes[0]!.bookingId === confirmed && !bookingIds.has(confirmed),
    "Exactly one successful booking must match independent committed truth per burst");
    bookingIds.add(confirmed);
    assert(writes.filter(isCapacityConflict).length === writesPerGroup - 1,
      "The other nine concurrent booking attempts must be expected capacity conflicts");
  }
  assert(new Set(readTargets.values()).size === 2 && [...readTargets.values()].every((target) => !targetKeys.has(target)),
    "Starvation evidence must use two distinct unrelated read targets");
  return contention;
}

function isCapacityConflict(row: BenchmarkSample) {
  return row.operation === "booking" && row.status === 409 && row.errorCode === "INVENTORY_CAPACITY_CONFLICT";
}

function isDocumentedRateLimit(row: BenchmarkSample) {
  return row.status === 429 && row.errorCode === "RATE_LIMITED";
}

function isReadSuccess(row: BenchmarkSample) {
  return row.operation !== "booking" && row.status === 200 && row.errorCode === undefined;
}

function p95(rows: BenchmarkSample[]) {
  assert(rows.length > 0, "Percentiles require observed request timings");
  const sorted = rows.map((row) => row.completedOffsetMs - row.dispatchOffsetMs).sort((a, b) => a - b);
  return sorted[Math.ceil(0.95 * sorted.length) - 1]!;
}

function largestReadGap(successful: BenchmarkSample[], windows: Array<{ start: number; end: number }>) {
  const completions = successful.map(({ completedOffsetMs }) => completedOffsetMs).sort((a, b) => a - b);
  let largest = 0;
  for (const { start, end } of windows) {
    let previous = start;
    for (const complete of completions) {
      if (complete < start) continue;
      if (complete > end) break;
      largest = Math.max(largest, complete - previous);
      previous = complete;
    }
    largest = Math.max(largest, end - previous);
  }
  return largest;
}

const rounded = (value: number) => Math.round(value * 1000) / 1000;

export function recomputeBenchmarkSummary(input: BenchmarkInput) {
  assert(input.formatVersion === 1 && (input.engine === "postgres" || input.engine === "mysql"),
    "Unsupported benchmark format or engine");
  assert(isDeepStrictEqual(input.config, BENCHMARK_CONFIG), "The workload differs from the reference schedule");
  verifyResources(input);
  const samples = applicationSamples(input.samples);
  assert(Number.isFinite(input.elapsedMs) && input.elapsedMs >= Math.max(...input.samples.map((row) => row.completedOffsetMs)),
    "Observed elapsed time must include all response completions");
  const contention = verifyGroups(samples, input.groups);
  const { warmupGroups, measuredGroups, periodMs } = BENCHMARK_CONFIG;
  const measured = samples.slice(warmupGroups).flat();
  const warmed = samples.slice(0, warmupGroups).flat();
  assert(["room", "museum"].every((variant) => warmed.some((row) => isReadSuccess(row)
    && row.routeVariant === variant && row.completedOffsetMs < warmupGroups * periodMs)
    && measured.some((row) => isReadSuccess(row) && row.routeVariant === variant)),
  "Both public read variants must warm the pool and run during measurement");
  const reads = measured.filter(({ operation }) => operation !== "booking");
  const writes = measured.filter(({ operation }) => operation === "booking");
  const successful = reads.filter(isReadSuccess);
  const readP95Ms = p95(successful);
  const writeP95Ms = p95(writes);
  const rateLimited = measured.filter(isDocumentedRateLimit).length;
  const unexpectedErrors = measured.filter((row) =>
    !isReadSuccess(row) && !(row.operation === "booking" && row.status === 201)
    && !isCapacityConflict(row) && !isDocumentedRateLimit(row)).length;
  const maximumUnrelatedReadGapMs = largestReadGap(successful, contention.slice(warmupGroups));
  const unexpectedErrorRate = unexpectedErrors / measured.length;
  if (input.engine === "postgres") {
    assert(readP95Ms <= 300, `PostgreSQL read p95 is ${rounded(readP95Ms)} ms, above 300 ms`);
    assert(writeP95Ms <= 1000, `PostgreSQL write p95 is ${rounded(writeP95Ms)} ms, above 1000 ms`);
    assert(unexpectedErrorRate < 0.01, "PostgreSQL unexpected errors reached one percent");
  }
  assert(maximumUnrelatedReadGapMs <= maximumReadStarvationMs,
    "Sustained unrelated-read starvation during booking contention");
  return {
    warmupRequests: warmed.length,
    warmupDurationMs: warmupGroups * periodMs,
    elapsedMs: rounded(input.elapsedMs),
    measuredRequests: measured.length,
    measuredDurationMs: measuredGroups * periodMs,
    offeredRequestsPerSecond: measured.length * 1000 / (measuredGroups * periodMs),
    reads: reads.length,
    availabilityReads: reads.filter(({ operation }) => operation === "availability").length,
    listReads: reads.filter(({ operation }) => operation === "list").length,
    successfulReads: successful.length,
    writes: writes.length,
    confirmedBookings: measuredGroups,
    expectedCapacityConflicts: writes.filter(isCapacityConflict).length,
    rateLimited,
    unexpectedErrors,
    unexpectedErrorRate,
    maxDispatchLagMs: rounded(Math.max(...measured.map((row) => row.dispatchOffsetMs - row.scheduledOffsetMs))),
    readP95Ms: rounded(readP95Ms),
    writeP95Ms: rounded(writeP95Ms),
    maximumUnrelatedReadGapMs: rounded(maximumUnrelatedReadGapMs),
    confirmedOverbooking: 0,
  };
}

export type BenchmarkResult = BenchmarkInput & { summary: ReturnType<typeof recomputeBenchmarkSummary> };

export function validateBenchmarkResult(result: BenchmarkResult) {
  const summary = recomputeBenchmarkSummary(result);
  assert(isDeepStrictEqual(summary, result.summary), "Reported summary differs from independently recomputed metrics");
  return summary;
}
