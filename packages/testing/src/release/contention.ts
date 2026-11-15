import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

const contentionIds = [
  "CC-01", "CC-02", "CC-03", "CC-04", "CC-05", "CC-06",
  "CC-07", "CC-08", "CC-09", "CC-10", "CC-11", "CC-12",
] as const;

export type CommonContentionId = (typeof contentionIds)[number];
export type ContentionImplementation =
  | "meeting-room" | "auto-service" | "salon" | "clinic" | "museum" | "academy";
export type ContentionTarget = "postgres" | "mysql" | "sqlite";

export function commonContentionIds(
  implementation: ContentionImplementation,
): readonly CommonContentionId[] {
  return Object.freeze(contentionIds.filter((id) => (
    id !== (implementation === "academy" ? "CC-02" : "CC-11")
  )));
}

export interface ContentionCommand {
  readonly path: string;
  readonly method?: "GET" | "POST";
  readonly headers?: HeadersInit;
  readonly body?: unknown;
  readonly idempotencyKey?: string;
}

export interface ContentionResponse {
  readonly status: number;
  readonly body: Readonly<Record<string, unknown>>;
  readonly retryAfter: string | null;
}

export interface ContentionBooking {
  readonly bookingId: string;
  readonly serviceOfferingId: string;
  readonly occurrenceId: string | null;
  readonly seriesId: string | null;
  readonly status: string;
  readonly partySize: number;
  readonly startInstant: string;
  readonly endInstant: string;
  readonly holdExpiresInstant: string | null;
}

export interface ContentionAllocation {
  readonly bookingId: string;
  readonly requirementId: string | null;
  readonly targetKind: "RESOURCE" | "RESOURCE_POOL";
  readonly targetId: string;
  readonly quantity: number;
  readonly startInstant: string;
  readonly endInstant: string;
}

export interface ContentionSnapshot {
  readonly databaseInstant: string;
  readonly bookings: readonly ContentionBooking[];
  readonly allocations: readonly ContentionAllocation[];
  readonly occurrences: readonly Readonly<{
    occurrenceId: string;
    capacity: number | null;
    reserved: number | null;
  }>[];
  readonly resourceCapacity: readonly Readonly<{ targetId: string; capacity: number | null }>[];
  readonly auditTargets: readonly string[];
  readonly outboxTargets: readonly string[];
  readonly idempotencyKeys: readonly string[];
  readonly seriesIds: readonly string[];
}

export interface ContentionBookingCommand {
  readonly command: ContentionCommand;
  readonly expectedAllocations: readonly Readonly<{
    requirementId: string | null;
    targetIds: readonly string[];
    quantity: number;
  }>[];
}

export interface ContentionControls {
  arm(input: Readonly<{
    originIndex: number;
    idempotencyKey: string;
    phase: "BEFORE_COMMIT" | "AFTER_COMMIT";
    behavior: "PAUSE" | "FAIL_TRANSIENT";
    failures?: number;
  }>): Promise<void>;
  waitForCheckpoint(originIndex: number): Promise<void>;
  release(originIndex: number): Promise<void>;
  attempts(originIndex: number): Promise<readonly Readonly<{
    attempt: number;
    transient: boolean;
  }>[]>;
}

export interface ContentionCaseContext {
  readonly implementation: ContentionImplementation;
  readonly target: ContentionTarget;
  readonly id: CommonContentionId;
  readonly origins: readonly string[];
  readonly applicationProcessIds?: readonly number[];
  record(evidence: Readonly<{
    publicState: unknown;
    persistedState: unknown;
    locale?: string;
    timeZone?: string;
  }>): void;
}

export interface ContentionFixture {
  readonly primary: ContentionBookingCommand;
  readonly capacity: number;
  readonly locale?: string;
  readonly timeZone?: string;
  inspect(): Promise<ContentionSnapshot>;
  readonly controls?: ContentionControls;
  readonly boundary?: Readonly<{
    overlapping: ContentionCommand;
    bufferOverlap: ContentionCommand;
    touching: ContentionBookingCommand;
  }>;
  readonly canonical?: Readonly<{
    contenders: readonly [ContentionCommand, ContentionCommand];
    expectedKeys: readonly string[];
    readAcquisitions(): Promise<readonly (readonly string[])[]>;
  }>;
  readonly expiry?: Readonly<{
    expiredBookingId: string;
    cleanup(): Promise<Readonly<{ affected: number; hasMore: boolean }>>;
  }>;
  readonly transitions?: readonly Readonly<{
    kind: "CANCEL" | "RESCHEDULE" | "PARTY_SIZE" | "PROMOTE";
    command: ContentionCommand;
    bookingId?: string;
  }>[];
  readonly series?: Readonly<{
    contender: ContentionBookingCommand;
    request: ContentionCommand;
  }>;
  readonly unrelated?: Readonly<{
    independentRead: ContentionCommand;
    independentWrite: ContentionBookingCommand;
    sameResourceWrite: ContentionCommand;
  }>;
  interrupt?(id: "CC-07" | "CC-08"): Promise<Readonly<{
    publicState: unknown;
    persistedState: unknown;
  }>>;
}

export async function executeContentionCommand(
  origin: string,
  command: ContentionCommand,
): Promise<ContentionResponse> {
  assert(command.path.startsWith("/") && !command.path.startsWith("//"), "Contention commands require a public path");
  const headers = new Headers(command.headers);
  const method = command.method ?? "POST";
  if (method !== "GET" && headers.has("cookie")) {
    headers.set("origin", new URL(origin).origin);
  }
  if (command.body !== undefined) headers.set("content-type", "application/json");
  if (command.idempotencyKey !== undefined) headers.set("idempotency-key", command.idempotencyKey);
  const response = await fetch(new URL(command.path, origin), {
    method,
    headers,
    body: command.body === undefined ? undefined : JSON.stringify(command.body),
    signal: AbortSignal.timeout(30_000),
    redirect: "error",
  });
  const body: unknown = await response.json();
  assert(body !== null && typeof body === "object", "Public contention response is not JSON");
  return {
    status: response.status,
    body: body as Readonly<Record<string, unknown>>,
    retryAfter: response.headers.get("retry-after"),
  };
}

const contentionConflictCodes = new Set([
  "INVENTORY_CAPACITY_CONFLICT",
  "OCCURRENCE_CAPACITY_CONFLICT",
  "RESOURCE_ASSIGNMENT_CONFLICT",
]);

function assertCapacityConflict(response: ContentionResponse, operation = "booking") {
  assert.equal(response.status, 409, `Expected a capacity conflict for ${operation}, received ${response.status} (${String(response.body.code ?? "no code")})`);
  assert(contentionConflictCodes.has(String(response.body.code)), `Expected a documented capacity conflict for ${operation}, received ${String(response.body.code ?? "no code")}`);
}

function assertSuccessful(response: ContentionResponse) {
  assert(response.status >= 200 && response.status < 300, `Unexpected public response ${response.status} (${response.body.code ?? "no code"})`);
}

function idFromResponse(response: ContentionResponse) {
  assertSuccessful(response);
  assert.equal(typeof response.body.bookingId, "string", "A public booking outcome lacks the committed booking ID");
  return response.body.bookingId as string;
}

function assertCompleteBooking(
  response: ContentionResponse,
  booking: ContentionBookingCommand,
  snapshot: ContentionSnapshot,
) {
  const id = idFromResponse(response);
  const persisted = snapshot.bookings.find((candidate) => candidate.bookingId === id);
  assert(persisted, "The public booking response has no committed booking");
  assert.equal(persisted.status, response.body.status, "Public and committed booking statuses differ");
  const allocations = snapshot.allocations.filter((allocation) => allocation.bookingId === id);
  assert.equal(allocations.length, booking.expectedAllocations.length, "The booking allocation set is incomplete");
  for (const expected of booking.expectedAllocations) {
    assert(allocations.some((allocation) => (
      allocation.requirementId === expected.requirementId
      && expected.targetIds.includes(allocation.targetId)
      && allocation.quantity === expected.quantity
    )), "A booking allocation does not satisfy its expected resource requirement");
  }
  assert(snapshot.auditTargets.includes(id), "A committed booking lacks its audit");
  assert(snapshot.outboxTargets.includes(id), "A committed booking lacks its outbox event");
  return id;
}

function assertCapacity(snapshot: ContentionSnapshot) {
  const active = new Set(snapshot.bookings.filter((booking) => (
    booking.status === "CONFIRMED" || booking.status === "PENDING"
    || (booking.status === "HOLD"
      && booking.holdExpiresInstant !== null
      && booking.holdExpiresInstant > snapshot.databaseInstant)
  )).map(({ bookingId }) => bookingId));
  for (const occurrence of snapshot.occurrences) {
    if (occurrence.capacity === null) continue;
    assert(occurrence.reserved !== null && occurrence.reserved >= 0, "Occurrence counter fell below zero");
    const activeParty = snapshot.bookings.filter((booking) => (
      booking.occurrenceId === occurrence.occurrenceId && active.has(booking.bookingId)
    )).reduce((total, booking) => total + booking.partySize, 0);
    assert(activeParty <= occurrence.capacity, "A finite occurrence was overbooked");
    assert(occurrence.reserved <= occurrence.capacity, "Occurrence counter exceeded capacity");
  }
  for (const resource of snapshot.resourceCapacity) {
    if (resource.capacity === null) continue;
    const allocations = snapshot.allocations.filter((allocation) => (
      allocation.targetId === resource.targetId && active.has(allocation.bookingId)
    ));
    for (const { startInstant } of allocations) {
      const quantity = allocations.filter((allocation) => (
        allocation.startInstant <= startInstant && allocation.endInstant > startInstant
      )).reduce((total, allocation) => total + allocation.quantity, 0);
      assert(quantity <= resource.capacity, "Overlapping allocations exceeded finite resource capacity");
    }
  }
}

function fragments(snapshot: ContentionSnapshot) {
  return {
    bookings: snapshot.bookings.length,
    allocations: snapshot.allocations.length,
    audits: snapshot.auditTargets.length,
    outbox: snapshot.outboxTargets.length,
    idempotency: snapshot.idempotencyKeys.length,
    series: snapshot.seriesIds.length,
  };
}

function withKey(command: ContentionCommand, idempotencyKey: string): ContentionCommand {
  return { ...command, idempotencyKey };
}

function required<T>(value: T | undefined, field: string): T {
  assert(value !== undefined, `Contention fixture lacks ${field}`);
  return value;
}

function barrierRequests(
  origins: readonly string[],
  commands: readonly ContentionCommand[],
) {
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const results = commands.map(async (command, index) => {
    await barrier;
    return executeContentionCommand(origins[index % origins.length]!, command);
  });
  release();
  return Promise.all(results);
}

function publicSummary(responses: readonly ContentionResponse[]) {
  return responses.map(({ status, body, retryAfter }) => ({
    status,
    code: body.code ?? null,
    bookingId: body.bookingId ?? null,
    state: body.state ?? null,
    retryAfter,
  }));
}

export async function runContentionCase(
  context: ContentionCaseContext,
  setup: () => ContentionFixture | Promise<ContentionFixture>,
): Promise<void> {
  const { id, origins } = context;
  assert(commonContentionIds(context.implementation).includes(id), "Common contention case does not apply to this vertical");
  assert.equal(new Set(origins).size, origins.length, "Contention requires independent application origins");
  assert(
    context.target === "sqlite" ? origins.length === 1 : origins.length >= 2,
    "Contention requires independent application origins for the selected database tier",
  );
  const processIds = context.applicationProcessIds;
  assert(processIds && processIds.length === origins.length
    && new Set(processIds).size === processIds.length
    && processIds.every((pid) => Number.isSafeInteger(pid) && pid > 1),
  "Contention requires an observed independent application process per origin");
  const fixture = await setup();
  if (id === "CC-07" || id === "CC-08") {
    const result = await required(fixture.interrupt, "interruption controller")(id);
    context.record({ ...result, locale: fixture.locale, timeZone: fixture.timeZone });
    return;
  }
  const before = await fixture.inspect();
  const responses = await runCase(context, fixture, before);
  const after = await fixture.inspect();
  assertCapacity(after);
  context.record({
    publicState: {
      responses: publicSummary(responses),
      applicationProcessIds: processIds,
      ...(id === "CC-04" || id === "CC-05"
        ? { retries: await fixture.controls!.attempts(0) }
        : {}),
    },
    persistedState: {
      before,
      after,
      ...(id === "CC-03" ? { guardOrder: await fixture.canonical!.readAcquisitions() } : {}),
    },
    locale: fixture.locale,
    timeZone: fixture.timeZone,
  });
}

async function runCase(
  { id, origins, target }: ContentionCaseContext,
  fixture: ContentionFixture,
  before: ContentionSnapshot,
): Promise<readonly ContentionResponse[]> {
  const primary = fixture.primary.command;
  const send = (command: ContentionCommand, index = 0) => (
    executeContentionCommand(origins[index % origins.length]!, command)
  );
  switch (id) {
    case "CC-01": {
      assert(Number.isSafeInteger(fixture.capacity) && fixture.capacity > 0 && fixture.capacity < 10);
      const commands = Array.from({ length: 10 }, (_, index) => withKey(primary, `cc01-${index}`));
      const results = await barrierRequests(origins, commands);
      const after = await fixture.inspect();
      const ids = results.filter(({ status }) => status === 201)
        .map((result) => assertCompleteBooking(result, fixture.primary, after));
      assert.equal(new Set(ids).size, fixture.capacity, "Last-seat contender count was incorrect");
      assert.equal(after.bookings.length - before.bookings.length, ids.length, "Losing requests persisted bookings");
      assert.equal(after.idempotencyKeys.length - before.idempotencyKeys.length, ids.length);
      for (const result of results) {
        if (result.status !== 201) assertCapacityConflict(result);
      }
      return results;
    }
    case "CC-02": {
      const boundary = required(fixture.boundary, "legal overlapping and adjacent intervals");
      const baseline = await send(withKey(primary, "cc02-baseline"));
      const [overlap, buffer, touching] = await barrierRequests(origins, [
        withKey(boundary.overlapping, "cc02-overlap"),
        withKey(boundary.bufferOverlap, "cc02-buffer"),
        withKey(boundary.touching.command, "cc02-touching"),
      ]);
      assertCapacityConflict(overlap!);
      assertCapacityConflict(buffer!);
      const after = await fixture.inspect();
      const first = assertCompleteBooking(baseline, fixture.primary, after);
      const last = assertCompleteBooking(touching!, boundary.touching, after);
      const firstAllocations = after.allocations.filter(({ bookingId }) => bookingId === first);
      const lastAllocations = after.allocations.filter(({ bookingId }) => bookingId === last);
      assert(firstAllocations.some((firstAllocation) => lastAllocations.some((lastAllocation) => (
        lastAllocation.targetId === firstAllocation.targetId
        && firstAllocation.endInstant === lastAllocation.startInstant
      ))), "The adjacent bookings did not touch at an effective allocation boundary");
      assert.equal(after.bookings.length - before.bookings.length, 2);
      return [baseline, overlap!, buffer!, touching!];
    }
    case "CC-03": {
      const canonical = required(fixture.canonical, "canonical guard inputs and acquisition journal");
      assert(canonical.expectedKeys.length >= 2, "The canonical guard case must span several keys");
      assert.notDeepEqual(canonical.contenders[0].body, canonical.contenders[1].body, "The contenders used identical presentation order");
      const results = await barrierRequests(origins, canonical.contenders.map((command, index) => withKey(command, `cc03-${index}`)));
      const journal = await canonical.readAcquisitions();
      assert.equal(journal.length, 2, "Each contender needs an acquisition journal");
      for (const acquisitions of journal) {
        assert.deepEqual([...new Set(acquisitions)], canonical.expectedKeys);
      }
      const successes = results.filter(({ status }) => status === 201);
      assert(successes.length >= 1);
      const after = await fixture.inspect();
      for (const result of successes) assertCompleteBooking(result, fixture.primary, after);
      for (const result of results) if (result.status !== 201) assertCapacityConflict(result);
      assert.equal(after.bookings.length - before.bookings.length, successes.length);
      return results;
    }
    case "CC-04":
    case "CC-05": {
      const controls = required(fixture.controls, "classified database error injection");
      const idempotencyKey = id.toLowerCase();
      const failures = id === "CC-04" ? 2 : 3;
      await controls.arm({
        originIndex: 0,
        idempotencyKey,
        phase: "BEFORE_COMMIT",
        behavior: "FAIL_TRANSIENT",
        failures,
      });
      const result = await send(withKey(primary, idempotencyKey));
      const attempts = await controls.attempts(0);
      assert.deepEqual(attempts.map(({ attempt }) => attempt), [1, 2, 3], "The operation did not follow the bounded transaction retry policy");
      assert.deepEqual(attempts.map(({ transient }) => transient), [true, true, id === "CC-05"]);
      const after = await fixture.inspect();
      if (id === "CC-05") {
        assert.equal(result.status, 503);
        assert.equal(result.body.code, "INVENTORY_CONTENTION");
        assert.equal(result.retryAfter, "1");
        assert.deepEqual(fragments(after), fragments(before), "Exhausted retries left persistent fragments");
      } else {
        assertCompleteBooking(result, fixture.primary, after);
        assert.equal(after.bookings.length - before.bookings.length, 1);
        assert.equal(after.auditTargets.length - before.auditTargets.length, 1);
        assert.equal(after.outboxTargets.length - before.outboxTargets.length, 1);
        assert.equal(after.idempotencyKeys.length - before.idempotencyKeys.length, 1);
      }
      return [result];
    }
    case "CC-06": {
      const command = withKey(primary, "cc06-same-command");
      const results = await barrierRequests(origins, [command, command]);
      for (const response of results) assertSuccessful(response);
      assert.deepEqual(results[0], results[1], "Equivalent concurrent callers saw different outcomes");
      const after = await fixture.inspect();
      assertCompleteBooking(results[0]!, fixture.primary, after);
      assert.equal(after.bookings.length - before.bookings.length, 1);
      assert.equal(after.auditTargets.length - before.auditTargets.length, 1);
      assert.equal(after.outboxTargets.length - before.outboxTargets.length, 1);
      assert.equal(after.idempotencyKeys.length - before.idempotencyKeys.length, 1);
      return results;
    }
    case "CC-09": {
      const expiry = required(fixture.expiry, "an expired hold and its real maintenance entry point");
      const hold = before.bookings.find(({ bookingId }) => bookingId === expiry.expiredBookingId);
      assert(hold?.status === "HOLD" && hold.holdExpiresInstant !== null && hold.holdExpiresInstant <= before.databaseInstant);
      const replacement = await send(withKey(primary, "cc09-replacement"));
      const afterReplacement = await fixture.inspect();
      assertCompleteBooking(replacement, fixture.primary, afterReplacement);
      assertCapacity(afterReplacement);
      const previousStatus = afterReplacement.bookings.find(({ bookingId }) => bookingId === hold.bookingId)?.status;
      assert(previousStatus === "HOLD" || previousStatus === "EXPIRED", "The retained hold became inconsistent");
      const cleanup = await expiry.cleanup();
      assert.equal(cleanup.affected, previousStatus === "HOLD" ? 1 : 0, "Hold expiry must happen exactly once");
      const afterCleanup = await fixture.inspect();
      const repeat = await expiry.cleanup();
      assert.equal(repeat.affected, 0, "Repeated cleanup did not settle as a no-op");
      const afterRepeat = await fixture.inspect();
      assert.deepEqual(afterRepeat.occurrences, afterCleanup.occurrences, "Repeated cleanup released capacity twice");
      assert.deepEqual(fragments(afterRepeat), fragments(afterCleanup), "Repeated cleanup left duplicate mutations");
      assert.equal(afterRepeat.bookings.find(({ bookingId }) => bookingId === hold.bookingId)?.status, "EXPIRED");
      assert.equal(
        afterRepeat.auditTargets.filter((bookingId) => bookingId === hold.bookingId).length
          - before.auditTargets.filter((bookingId) => bookingId === hold.bookingId).length,
        1,
        "The expired hold lacks exactly one committed expiry audit",
      );
      return [replacement];
    }
    case "CC-10": {
      const transitions = required(fixture.transitions, "competing cancellation, reschedule, quantity change, and promotion");
      assert.deepEqual(transitions.map(({ kind }) => kind).sort(), ["CANCEL", "PARTY_SIZE", "PROMOTE", "RESCHEDULE"]);
      const results = await barrierRequests(origins, transitions.map(({ command }, index) => withKey(command, `cc10-${index}`)));
      const after = await fixture.inspect();
      let commits = 0;
      for (const [index, response] of results.entries()) {
        const { bookingId, kind } = transitions[index]!;
        if (response.status >= 200 && response.status < 300) {
          if (kind === "PROMOTE" && response.body.state === "NO_CANDIDATE") continue;
          const resultId = idFromResponse(response);
          if (bookingId !== undefined) assert.equal(resultId, bookingId);
          const booking = after.bookings.find((value) => value.bookingId === resultId);
          assert(booking, `The successful ${kind} did not persist a booking`);
          assert.equal(booking.status, response.body.status ?? response.body.bookingStatus);
          if (kind !== "PROMOTE") {
            assert.equal(booking.partySize, response.body.partySize);
            assert.equal(booking.startInstant, response.body.startInstant);
            assert.equal(booking.endInstant, response.body.endInstant);
          }
          const auditTarget = kind === "PROMOTE" ? response.body.waitlistEntryId : resultId;
          assert.equal(typeof auditTarget, "string");
          assert(
            after.auditTargets.filter((target) => target === auditTarget).length
              > before.auditTargets.filter((target) => target === auditTarget).length,
            `The successful ${kind} did not persist its audit`,
          );
          assert(after.outboxTargets.filter((target) => target === resultId).length
            > before.outboxTargets.filter((target) => target === resultId).length,
          `The successful ${kind} did not persist its booking event`);
          commits += 1;
          continue;
        }
        if (response.status === 503 && response.body.code === "INVENTORY_CONTENTION") {
          assert.equal(response.retryAfter, "1", "A retryable transition conflict lacks its retry hint");
        } else {
          assertCapacityConflict(response, kind);
        }
        if (bookingId === undefined) continue;
        assert.deepEqual(after.bookings.find((booking) => booking.bookingId === bookingId), before.bookings.find((booking) => booking.bookingId === bookingId), "A losing mutation changed its original booking");
        assert.deepEqual(after.allocations.filter((allocation) => allocation.bookingId === bookingId), before.allocations.filter((allocation) => allocation.bookingId === bookingId), "A losing mutation changed its original allocations");
      }
      assert(commits > 0, "No competing transition committed");
      return results;
    }
    case "CC-11": {
      const series = required(fixture.series, "a real series request and one conflicting occurrence");
      const controls = required(fixture.controls, "series contention barrier");
      await controls.arm({ originIndex: 0, idempotencyKey: "cc11-winner", phase: "BEFORE_COMMIT", behavior: "PAUSE" });
      const winner = send(withKey(series.contender.command, "cc11-winner"));
      let contender: Promise<ContentionResponse> | undefined;
      try {
        await Promise.race([
          controls.waitForCheckpoint(0),
          winner.then(() => { throw new Error("The booking completed before the series contender reached its barrier"); }),
        ]);
        contender = send(withKey(series.request, "cc11-series"), 1);
      } finally {
        await controls.release(0);
      }
      const [committed, conflicted] = await Promise.all([winner, required(contender, "series contender")]);
      assertCapacityConflict(conflicted);
      const after = await fixture.inspect();
      assertCompleteBooking(committed, series.contender, after);
      assert.deepEqual(after.seriesIds, before.seriesIds, "A conflicting series partially persisted");
      assert.equal(after.bookings.length - before.bookings.length, 1);
      assert.equal(after.allocations.length - before.allocations.length, series.contender.expectedAllocations.length);
      assert.equal(after.auditTargets.length - before.auditTargets.length, 1);
      assert.equal(after.outboxTargets.length - before.outboxTargets.length, 1);
      assert.equal(after.idempotencyKeys.length - before.idempotencyKeys.length, 1);
      return [committed, conflicted];
    }
    case "CC-12":
      return unrelatedProgress(fixture, target, send);
    default:
      throw new TypeError(`Unexpected contention case ${id}`);
  }
}

async function unrelatedProgress(
  fixture: ContentionFixture,
  target: ContentionTarget,
  send: (command: ContentionCommand, index?: number) => Promise<ContentionResponse>,
) {
  const unrelated = required(fixture.unrelated, "both related and unrelated inventory paths");
  const controls = required(fixture.controls, "independent inventory hold barrier");
  const baselineRead = await send(unrelated.independentRead, 1);
  assertSuccessful(baselineRead);
  await controls.arm({ originIndex: 0, idempotencyKey: "cc12-hot", phase: "BEFORE_COMMIT", behavior: "PAUSE" });
  const hot = send(withKey(fixture.primary.command, "cc12-hot"));
  let related: Promise<ContentionResponse> | undefined;
  let independentWrite: Promise<ContentionResponse> | undefined;
  let independentRead: Promise<ContentionResponse> | undefined;
  try {
    await Promise.race([
      controls.waitForCheckpoint(0),
      hot.then(() => { throw new Error("The hot booking completed before entering its contention barrier"); }),
    ]);
    let relatedFinished = false;
    let independentWriteFinished = false;
    related = send(withKey(unrelated.sameResourceWrite, "cc12-related"), 1).finally(() => { relatedFinished = true; });
    independentWrite = send(withKey(unrelated.independentWrite.command, "cc12-independent"), 1)
      .finally(() => { independentWriteFinished = true; });
    independentRead = send(unrelated.independentRead, 1);
    if (target !== "sqlite") {
      const progress = await Promise.race([
        Promise.all([independentWrite, independentRead]),
        delay(2_000, undefined, { ref: false }),
      ]);
      assert(progress, "Unrelated requests were starved behind the hot inventory lock");
      progress.forEach(assertSuccessful);
      assert(!relatedFinished, "The related request passed a lock held by the first booking");
    } else {
      await delay(75);
      assert(!relatedFinished && !independentWriteFinished, "SQLite writes bypassed the single writer queue");
    }
  } finally {
    await controls.release(0);
  }
  const results = await Promise.all([
    hot,
    required(related, "related request"),
    required(independentWrite, "independent write"),
    required(independentRead, "independent read"),
  ]);
  const after = await fixture.inspect();
  assertCompleteBooking(results[0], fixture.primary, after);
  assertCapacityConflict(results[1]);
  assertCompleteBooking(results[2], unrelated.independentWrite, after);
  assertSuccessful(results[3]);
  return [baselineRead, ...results];
}
