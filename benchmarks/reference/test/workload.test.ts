import { describe, expect, test } from "vitest";

import { createBenchmarkResult } from "../report.js";
import { validateBenchmarkResult, type BenchmarkInput } from "../validate-result.js";

function measuredInput(engine: BenchmarkInput["engine"] = "postgres"): BenchmarkInput {
  const config = {
    warmupGroups: 8, measuredGroups: 30, periodMs: 2000,
    readsPerGroup: 190, writesPerGroup: 10, writeOffsetMs: 900,
  };
  const input: BenchmarkInput = {
    formatVersion: 1,
    engine,
    config,
    elapsedMs: 77000,
    environment: {
      app: { id: "a".repeat(64), image: "sha256:" + "c".repeat(64), cpus: 2, memoryBytes: 2147483648,
        peakMemoryBytes: 400000000, oomEvents: 0, memoryEvents: { oom: 0, oom_kill: 0 },
        oomKilled: false, processCount: 1, production: true, node: "v26.9.0", abi: "147", next: "16.2.10", entrypoint: "museum" },
      database: { id: "b".repeat(64), image: "sha256:" + "d".repeat(64), cpus: 1, memoryBytes: 2147483648,
        peakMemoryBytes: 300000000, oomEvents: 0, memoryEvents: { oom: 0, oom_kill: 0 },
        oomKilled: false, engine, version: "test-version" },
      startedAt: "2026-12-03T00:00:00Z", endedAt: "2026-12-03T00:02:00Z",
      host: { platform: "darwin", arch: "arm64", cpu: "test-cpu", cpuCount: 8, memoryBytes: 17000000000,
        docker: { cpus: 8, memoryBytes: 3000000000, cgroupVersion: "2", version: "29", architecture: "arm64" } },
      dataset: { anchorDate: "2026-12-03", counts: { rooms: 2, exhibits: 1, bookings: 500 } },
      pool: { size: 10, warmupVerified: true, observedSessions: 8 },
      settings: { maxConnections: 64 },
      source: { commit: "a".repeat(40), digest: "b".repeat(64) },
      cleanup: { appRemoved: true, databaseRemoved: true, networkRemoved: true, volumesRemoved: true, closedPorts: [32901, 32902] },
    },
    samples: [],
    groups: [],
  };
  for (let group = 0; group < 38; group++) {
    const phase = group < 8 ? "warmup" : "measured";
    const variant = group % 2 === 0 ? "room" : "museum";
    const start = group * 2000;
    const occurrenceId = variant === "museum" ? `exhibit-${group}` : null;
    const confirmed = `booking-${group}`;
    input.groups.push({ group, phase, variant, targetKey: `target-${group}`, occurrenceId,
      counter: variant === "museum" ? 1 : null, capacity: 1, allocatedQuantity: 1, activeQuantity: 1,
      confirmedBookingIds: [confirmed] });
    for (let read = 0; read < 190; read++) {
      const scheduledOffsetMs = start + (read < 90 ? read * 1000 / 90 : 1000 + (read - 90) * 10);
      input.samples.push({
        seq: input.samples.length, phase, variant, group, operation: read % 2 ? "list" : "availability",
        routeVariant: read % 2 ? "museum" : "room", targetKey: read % 2 ? "unrelated-museum" : "unrelated-room",
        scheduledOffsetMs, dispatchOffsetMs: scheduledOffsetMs + 1, completedOffsetMs: scheduledOffsetMs + 21,
        status: 200,
      });
    }
    for (let write = 0; write < 10; write++) {
      input.samples.push({
        seq: input.samples.length, phase, variant, routeVariant: variant, group, occurrenceId,
        operation: "booking", targetKey: `target-${group}`,
        scheduledOffsetMs: start + 900, dispatchOffsetMs: start + 901 + write / 10,
        completedOffsetMs: start + 941 + write / 10, status: write === 0 ? 201 : 409,
        ...(write === 0 ? { bookingId: confirmed } : { errorCode: "INVENTORY_CAPACITY_CONFLICT" }),
      });
    }
  }
  return input;
}

describe("reference workload report", () => {
  test("recomputes the complete schedule, conflict counts and measured percentiles", () => {
    const result = createBenchmarkResult(measuredInput());
    const summary = validateBenchmarkResult(result);
    expect(summary).toMatchObject({
      measuredRequests: 6000, measuredDurationMs: 60000, offeredRequestsPerSecond: 100,
      reads: 5700, writes: 300, expectedCapacityConflicts: 270, unexpectedErrors: 0,
      readP95Ms: 20, writeP95Ms: 40,
    });
  });

  test("rejects falsified percentiles, missing requests and a late dispatch", () => {
    const result = createBenchmarkResult(measuredInput());
    expect(() => validateBenchmarkResult({ ...result, summary: { ...result.summary, readP95Ms: 1 } })).toThrow(/summary/i);
    const missing = measuredInput();
    missing.samples.pop();
    expect(() => createBenchmarkResult(missing)).toThrow(/sample|schedule/i);
    const delayed = measuredInput();
    delayed.samples[0]!.dispatchOffsetMs += 2000;
    delayed.samples[0]!.completedOffsetMs += 2000;
    expect(() => createBenchmarkResult(delayed)).toThrow(/dispatch/i);
  });

  test("requires ten overlapping attempts and independently committed capacity-one state", () => {
    const queued = measuredInput();
    const lastWrite = queued.samples[199]!;
    lastWrite.dispatchOffsetMs += 50;
    lastWrite.completedOffsetMs += 50;
    expect(() => createBenchmarkResult(queued)).toThrow(/concurren|overlap/i);
    const oversold = measuredInput();
    oversold.groups[8]!.allocatedQuantity = 2;
    expect(() => createBenchmarkResult(oversold)).toThrow(/capacity|oversell/i);
  });

  test("requires a warmed production pool and exact observed resource limits without OOM", () => {
    const notWarmed = measuredInput();
    notWarmed.environment.pool.warmupVerified = false;
    expect(() => createBenchmarkResult(notWarmed)).toThrow(/warm/i);
    const unlimited = measuredInput();
    unlimited.environment.app.cpus = 0;
    expect(() => createBenchmarkResult(unlimited)).toThrow(/CPU|resource/i);
    const oom = measuredInput();
    oom.environment.database.oomEvents = 1;
    expect(() => createBenchmarkResult(oom)).toThrow(/OOM/i);
  });

  test("applies the PostgreSQL latency threshold without using it for MySQL", () => {
    for (const engine of ["postgres", "mysql"] as const) {
      const input = measuredInput(engine);
      for (const sample of input.samples) {
        if (sample.phase === "measured" && sample.operation !== "booking") sample.completedOffsetMs += 320;
      }
      if (engine === "postgres") expect(() => createBenchmarkResult(input)).toThrow(/read p95/i);
      else expect(createBenchmarkResult(input).summary.readP95Ms).toBe(340);
    }
  });

  test("reports documented rate limits separately and rejects one-percent unexpected PostgreSQL errors", () => {
    const input = measuredInput();
    const reads = input.samples.filter((sample) => sample.phase === "measured" && sample.operation !== "booking");
    reads[0]!.status = 429;
    reads[0]!.errorCode = "RATE_LIMITED";
    expect(createBenchmarkResult(input).summary).toMatchObject({ rateLimited: 1, unexpectedErrors: 0 });
    for (let index = 1; index <= 60; index++) reads[index]!.status = 500;
    expect(() => createBenchmarkResult(input)).toThrow(/unexpected errors/i);
  });

  test("detects sustained unrelated-read starvation during a held booking burst", () => {
    const input = measuredInput("mysql");
    for (const sample of input.samples.filter(({ group }) => group === 8)) {
      sample.completedOffsetMs += sample.operation === "booking" ? 1200 : 2600;
    }
    const neighboring = input.samples.filter(({ group, operation }) => group === 9 && operation !== "booking");
    for (const read of neighboring) read.completedOffsetMs += 2600;
    expect(() => createBenchmarkResult(input)).toThrow(/starvation/i);
  });

  test("requires reads and writes to identify genuinely distinct inventory targets", () => {
    const input = measuredInput();
    input.samples[0]!.targetKey = input.groups[0]!.targetKey;
    expect(() => createBenchmarkResult(input)).toThrow(/unrelated/i);
  });
});
