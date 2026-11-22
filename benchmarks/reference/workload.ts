import assert from "node:assert/strict";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

import {
  createBenchmarkDataSource,
  loadDataset,
  model,
  type BenchmarkDataset,
  type BenchmarkVariant,
  type BookingTarget,
} from "./dataset.ts";

type Phase = "warmup" | "measured";
const groupPeriodMs = 2_000;
const writesPerGroup = 10;
const writeOffsetMs = 900;
const apiPath = "/api/reserbase/v1";

interface Config {
  readonly warmupSeconds: number;
  readonly durationSeconds: number;
}

interface RequestPlan {
  readonly seq: number;
  readonly phase: Phase;
  readonly group: number;
  readonly variant: BenchmarkVariant;
  readonly routeVariant: BenchmarkVariant;
  readonly operation: "availability" | "booking";
  readonly occurrenceId: string | null;
  readonly targetKey: string;
  readonly scheduledOffsetMs: number;
  readonly actorIndex: number;
}

export function planRequests(config: Config, dataset: BenchmarkDataset): readonly RequestPlan[] {
  const warmupGroups = config.warmupSeconds * 1_000 / groupPeriodMs;
  const measuredGroups = config.durationSeconds * 1_000 / groupPeriodMs;
  assert(Number.isSafeInteger(warmupGroups) && warmupGroups > 0);
  assert(Number.isSafeInteger(measuredGroups) && measuredGroups > 0);
  assert.equal(dataset.groups.length, warmupGroups + measuredGroups);

  const actor = { room: 0, museum: 0 };
  return dataset.groups.flatMap((target) => {
    const phase = target.group < warmupGroups ? "warmup" : "measured";
    const offset = target.group * groupPeriodMs;
    const requests: Omit<RequestPlan, "seq" | "actorIndex">[] = [];
    for (const [second, readCount] of [90, 100].entries()) {
      for (let index = 0; index < readCount; index++) {
        const routeVariant = index % 2 === 0 ? "room" : "museum";
        requests.push({
          phase, group: target.group, variant: target.variant, operation: "availability",
          routeVariant, targetKey: model[routeVariant].independent,
          occurrenceId: routeVariant === "museum" ? `museum-gallery-${target.day}` : null,
          scheduledOffsetMs: offset + second * 1_000 + index * (1_000 / readCount),
        });
      }
    }
    for (let index = 0; index < writesPerGroup; index++) {
      requests.push({
        phase, group: target.group, variant: target.variant, routeVariant: target.variant, operation: "booking",
        targetKey: target.targetKey, occurrenceId: target.occurrenceId, scheduledOffsetMs: offset + writeOffsetMs,
      });
    }
    requests.sort((left, right) => left.scheduledOffsetMs - right.scheduledOffsetMs);
    return requests.map((request, index) => ({
      ...request, seq: target.group * 200 + index,
      actorIndex: actor[request.routeVariant]++ % dataset.sessions[request.routeVariant].length,
    }));
  });
}

function publicRequest(plan: RequestPlan, target: BookingTarget) {
  if (plan.operation === "availability") {
    const query = new URLSearchParams({
      serviceOfferingId: model[plan.routeVariant].independent,
      startLocalDate: target.day, endLocalDate: target.day, durationMinutes: "60",
    });
    return { path: `${apiPath}/availability?${query}` };
  }
  const serviceOfferingId = model[target.variant].contention;
  return {
    path: `${apiPath}/bookings`,
    body: {
      serviceOfferingId,
      requestedTime: target.variant === "room"
        ? { kind: "ON_DEMAND", startInstant: target.start, endInstant: target.end, timeZone: "UTC" }
        : { kind: "FIXED_OCCURRENCE", occurrenceId: target.occurrenceId },
      partySize: 1,
      participantIds: [],
      resourceSelections: target.variant === "room" ? [{
        requirementId: `${serviceOfferingId}-requirement`, targetKind: "RESOURCE", targetId: `${serviceOfferingId}-room`,
      }] : [],
    },
  };
}

async function observeDurableState(config: Config, dataset: BenchmarkDataset) {
  const dataSource = createBenchmarkDataSource();
  await dataSource.initialize();
  try {
    const bookings = dataSource.getRepository("ReserbaseBooking");
    const allocations = dataSource.getRepository("ReserbaseBookingAllocation");
    const occurrences = dataSource.getRepository("ReserbaseOccurrence");
    const roomResource = await dataSource.getRepository("ReserbaseResource").findOneByOrFail({
      organizationId: model.room.organizationId, resourceId: `${model.room.contention}-room`,
    });
    assert.equal(roomResource.capacityState, "VALUE");
    return await Promise.all(dataset.groups.map(async (target) => {
      const { organizationId, contention } = model[target.variant];
      const rows = await bookings.findBy({
        organizationId, serviceOfferingId: contention,
        startAt: new Date(target.start), endAt: new Date(target.end),
      });
      const confirmed = rows.filter((row) => row.status === "CONFIRMED");
      const confirmedBookingIds = confirmed.map((row) => String(row.bookingId)).sort();
      const activeQuantity = rows.filter((row) => ["CONFIRMED", "PENDING", "HOLD"].includes(String(row.status)))
        .reduce((sum, row) => sum + Number(row.partySize), 0);
      const occurrence = target.occurrenceId === null ? null
        : await occurrences.findOneByOrFail({ organizationId, occurrenceId: target.occurrenceId });
      const allocatedQuantity = occurrence === null
        ? (await allocations.findBy({
          organizationId, targetId: `${contention}-room`,
          allocationStartAt: new Date(target.start), allocationEndAt: new Date(target.end),
        })).reduce((sum, row) => sum + Number(row.quantity), 0)
        : activeQuantity;
      return {
        phase: target.group * groupPeriodMs < config.warmupSeconds * 1_000 ? "warmup" : "measured",
        group: target.group, variant: target.variant, targetKey: target.targetKey, occurrenceId: target.occurrenceId,
        capacity: occurrence === null ? Number(roomResource.capacityValue) : Number(occurrence.capacity),
        activeQuantity,
        counter: occurrence === null ? null : Number(occurrence.reservedQuantity),
        allocatedQuantity, confirmedBookingIds,
      };
    }));
  } finally {
    await dataSource.destroy();
  }
}

async function runWorkload(config: Config, dataset: BenchmarkDataset, origin: string, retainSample: (sample: object) => void) {
  const plans = planRequests(config, dataset);
  const start = performance.now() + 250;
  const samples = await Promise.all(plans.map(async ({ actorIndex, ...plan }) => {
    const target = dataset.groups[plan.group]!;
    const { path, body } = publicRequest({ ...plan, actorIndex }, target);
    const session = dataset.sessions[plan.routeVariant][actorIndex]!;
    const csrf = "benchmark-fixture-csrf";
    const headers: HeadersInit = {
      cookie: `__Host-reserbase_session=${session}; __Host-reserbase.csrf=${csrf}`,
      origin, "x-csrf-token": csrf, "x-organization-id": model[plan.routeVariant].organizationId,
      ...(body === undefined ? {} : {
        "content-type": "application/json", "idempotency-key": `benchmark-booking-${plan.seq}`,
      }),
    };
    const remainder = start + plan.scheduledOffsetMs - performance.now();
    if (remainder > 0) await delay(Math.ceil(remainder));
    const dispatchOffsetMs = performance.now() - start;
    let status = 0;
    let errorCode: string | undefined;
    let bookingId: string | undefined;
    try {
      const response = await fetch(new URL(path, origin), {
        headers, redirect: "error", method: body === undefined ? "GET" : "POST",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(5_000),
      });
      status = response.status;
      const payload = await response.json() as {
        code?: string; bookingId?: string; status?: string;
      } | readonly unknown[];
      if (status === 200 && plan.operation === "availability") {
        if (!Array.isArray(payload) || !payload.some((slot) => (
          slot !== null && typeof slot === "object"
          && typeof slot.startInstant === "string"
          && slot.startInstant.startsWith(target.day)
          && (plan.routeVariant !== "museum" || slot.occurrenceId === `museum-gallery-${target.day}`)
        ))) errorCode = "INVALID_AVAILABILITY_RESPONSE";
      } else if (status === 201 && plan.operation === "booking") {
        const booking = payload as { bookingId?: string; status?: string };
        if (typeof booking.bookingId === "string" && booking.status === "CONFIRMED") bookingId = booking.bookingId;
        else errorCode = "INVALID_BOOKING_RESPONSE";
      } else {
        const code = (payload as { code?: unknown }).code;
        errorCode = typeof code === "string" && /^[A-Z][A-Z0-9_]{0,79}$/u.test(code) ? code : "UNEXPECTED_HTTP_RESPONSE";
      }
    } catch (error) {
      errorCode = error instanceof Error && error.name === "TimeoutError"
        ? "CLIENT_TIMEOUT" : status === 0 ? "CLIENT_TRANSPORT_ERROR" : "INVALID_RESPONSE";
    }
    const sample = { ...plan, dispatchOffsetMs, completedOffsetMs: performance.now() - start, status,
      ...(errorCode === undefined ? {} : { errorCode }),
      ...(bookingId === undefined ? {} : { bookingId }) };
    retainSample(sample);
    return sample;
  }));
  const elapsedMs = performance.now() - start;
  const groups = await observeDurableState(config, dataset);
  return {
    dataset: { anchorDate: dataset.anchorDate, counts: dataset.counts },
    samples, groups, elapsedMs,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const config = JSON.parse(await readFile(process.argv[2]!, "utf8")) as Config;
  const origin = process.env.RESERBASE_PUBLIC_ORIGIN;
  const output = process.env.RESERBASE_BENCHMARK_WORKLOAD;
  assert(origin && output?.startsWith("/"));
  const dataset = await loadDataset();
  const partialPath = output + ".samples.jsonl";
  const partial = createWriteStream(partialPath, { flags: "wx", mode: 0o600 });
  await once(partial, "open");
  let partialFailure: Error | undefined;
  partial.on("error", (error) => { partialFailure = error; });
  try {
    const result = await runWorkload(config, dataset, origin, (sample) => {
      partial.write(JSON.stringify(sample) + "\n");
    });
    if (partialFailure !== undefined) throw partialFailure;
    const finished = once(partial, "finish");
    partial.end();
    await finished;
    await writeFile(output, JSON.stringify(result), { flag: "wx", mode: 0o600 });
    await rm(partialPath);
  } finally {
    if (!partial.writableEnded) partial.end();
  }
}
