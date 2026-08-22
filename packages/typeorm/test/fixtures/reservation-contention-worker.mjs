import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

import { DataSource } from "typeorm";
import { createServer } from "vite";

const repositoryRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const coreSource = fileURLToPath(
  new URL("../../../core/src/index.ts", import.meta.url),
);

let active = false;
let dataSource;
let databaseTimeReads = () => 0;
let releaseBarrier;
let released = false;
let vite;

function report(type, value = {}) {
  if (process.connected) {
    process.send?.({ type, pid: process.pid, ...value });
  }
}

function record(value, label) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object.`);
  }
  return value;
}

function text(value, label) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string.`);
  }
  return value;
}

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

function jsonValue(value) {
  if (value === undefined) {
    return null;
  }
  return JSON.parse(JSON.stringify(value));
}

function errorCode(core, error) {
  if (error instanceof core.StableError) {
    return error.code;
  }
  if (typeof error !== "object" || error === null) {
    return "UNKNOWN";
  }
  return String(
    error.code
      ?? error.driverError?.code
      ?? error.cause?.code
      ?? "UNKNOWN",
  );
}

function errorMessage(error) {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function waitForRelease() {
  if (released) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    releaseBarrier = { reject, resolve };
  });
}

function release() {
  released = true;
  releaseBarrier?.resolve();
  releaseBarrier = undefined;
}

function rejectRelease(error) {
  releaseBarrier?.reject(error);
  releaseBarrier = undefined;
}

async function close() {
  const closingDataSource = dataSource;
  const closingVite = vite;
  dataSource = undefined;
  vite = undefined;
  await Promise.allSettled([
    closingDataSource?.isInitialized
      ? closingDataSource.destroy()
      : Promise.resolve(),
    closingVite?.close() ?? Promise.resolve(),
  ]);
}

function contextFrom(core, value) {
  const input = record(value, "Reservation worker context");
  return core.requireOrganizationContext(Object.freeze({
    principal: input.principal,
    organizationId: input.organizationId,
    locale: input.locale ?? "en",
    timeZone: input.timeZone ?? "UTC",
    permissions: input.permissions ?? [],
    requestId: input.requestId,
    session: input.session ?? null,
  }));
}

function useFixedDatabaseTime(activeDataSource, instant) {
  const fixedTime = new Date(instant);
  if (Number.isNaN(fixedTime.getTime())) {
    throw new TypeError("Reservation worker database time is invalid.");
  }
  const originalCreateQueryRunner = activeDataSource.createQueryRunner
    .bind(activeDataSource);
  let reads = 0;
  activeDataSource.createQueryRunner = (mode) => {
    const queryRunner = originalCreateQueryRunner(mode);
    const originalQuery = queryRunner.query.bind(queryRunner);
    queryRunner.query = async (...arguments_) => {
      const query = arguments_[0];
      if (
        activeDataSource.options.type === "mysql"
        && query
          === "SELECT ROUND(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000) AS current_time_ms"
      ) {
        reads += 1;
        return [{ current_time_ms: fixedTime.getTime() }];
      }
      if (
        activeDataSource.options.type === "postgres"
        && query === 'SELECT CURRENT_TIMESTAMP AS "current_time"'
      ) {
        reads += 1;
        return [{ current_time: new Date(fixedTime) }];
      }
      if (
        activeDataSource.options.type === "better-sqlite3"
        && query
          === "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS current_time"
      ) {
        reads += 1;
        return [{ current_time: fixedTime.toISOString() }];
      }
      return originalQuery(...arguments_);
    };
    return queryRunner;
  };
  return () => reads;
}

function seriesPlanFrom(core, value) {
  const plan = record(value, "Booking series plan");
  const created = core.createWeeklyBookingSeriesPlan({
    organizationId: plan.organizationId,
    bookingSeriesId: plan.bookingSeriesId,
    serviceOfferingId: plan.serviceOfferingId,
    scopeNodeId: plan.scopeNodeId,
    createdByPrincipalId: plan.createdByPrincipalId,
    firstLocalDate: plan.firstLocalDate,
    localStartTime: plan.localStartTime,
    durationMinutes: plan.durationMinutes,
    timeZone: plan.timeZone,
    rule: plan.rule,
    limits: plan.limits,
    exclusionRecurrenceIds: plan.exclusions ?? [],
  });
  if (
    plan.occurrences !== undefined
    && JSON.stringify(created.occurrences) !== JSON.stringify(plan.occurrences)
  ) {
    throw new TypeError(
      "Serialized booking series occurrences do not match the recurrence rule.",
    );
  }
  return created;
}

function storedOutcome(result) {
  return Object.freeze({
    status: 201,
    headers: Object.freeze({ "content-type": "application/json" }),
    body: jsonValue(result),
  });
}

function mutationClaim(mutation, operation) {
  const requestValue = mutation.requestValue ?? operation;
  const keyDigest = mutation.keyDigest ?? digest(text(
    mutation.idempotencyKey ?? mutation.key,
    "Reservation worker idempotency key",
  ));
  return Object.freeze({
    claimId: text(mutation.claimId, "Reservation worker claim identifier"),
    operation: text(mutation.operation, "Reservation worker mutation operation"),
    route: text(mutation.route, "Reservation worker mutation route"),
    keyDigest,
    requestFingerprint: mutation.requestFingerprint
      ?? digest(JSON.stringify(requestValue)),
    retentionSeconds: mutation.retentionSeconds ?? 86_400,
  });
}

function mutationTarget(mutation, operation, result) {
  const target = mutation.target === undefined
    ? {}
    : record(mutation.target, "Reservation worker audit target");
  const resultRecord = typeof result === "object" && result !== null
    ? result
    : {};
  const operationInput = typeof operation.input === "object"
    && operation.input !== null
    ? operation.input
    : {};
  return Object.freeze({
    type: text(
      target.type
        ?? (operation.kind === "series-create" ? "booking_series" : "booking"),
      "Reservation worker audit target type",
    ),
    id: text(
      target.id
        ?? resultRecord.bookingSeriesId
        ?? resultRecord.bookingId
        ?? operation.plan?.bookingSeriesId
        ?? operationInput.bookingSeriesId
        ?? operationInput.bookingId,
      "Reservation worker audit target identifier",
    ),
  });
}

async function runMutation(
  core,
  typeormPackage,
  context,
  operation,
  manager,
  perform,
) {
  if (operation.mutation === undefined) {
    return perform(manager);
  }
  const mutation = record(operation.mutation, "Reservation worker mutation");
  const claimInput = mutationClaim(mutation, operation);
  const idempotency = typeormPackage.createTypeOrmIdempotencyRepository(
    dataSource,
    manager,
  );
  const claim = await idempotency.claim(context, claimInput);
  if (claim.state === "REPLAY") {
    return claim.outcome;
  }
  const result = await perform(manager);
  const target = mutationTarget(mutation, operation, result);
  await typeormPackage.createTypeOrmAuditRepository(dataSource, manager).append(
    context,
    core.createAuditAppendInput({
      auditEntryId: text(
        mutation.auditEntryId,
        "Reservation worker audit entry identifier",
      ),
      action: mutation.action ?? `${claimInput.operation}.completed`,
      target,
      changeSummary: mutation.changeSummary ?? { targetId: target.id },
    }),
  );
  return idempotency.complete(context, {
    claimId: claim.claimId,
    outcome: storedOutcome(result),
  });
}

function transitionFrom(core, repository, context, operation) {
  const action = text(
    operation.action,
    "Reservation worker transition action",
  ).toUpperCase().replaceAll("-", "_");
  const input = record(operation.input, "Reservation worker transition input");
  if (action === "START" || action === "CREATE") {
    return Promise.resolve(core.startBooking({
      ...input,
      policySnapshot: core.createBookingLifecyclePolicySnapshot(
        record(input.policySnapshot, "Reservation worker policy snapshot"),
      ),
    }));
  }
  return repository.findById(
    context,
    text(input.bookingId, "Reservation worker booking identifier"),
  ).then((booking) => {
    if (booking === null) {
      throw new core.StableError(
        "TENANT_RECORD_NOT_FOUND",
        "The requested record was not found.",
      );
    }
    switch (action) {
      case "APPROVE":
        return core.approveBooking(booking, input);
      case "CANCEL":
        return core.cancelBooking(booking, input);
      case "CHANGE_PARTY_SIZE":
      case "PARTY_SIZE":
        return core.changeBookingPartySize(booking, input);
      case "COMPLETE":
        return core.completeBooking(booking, input);
      case "EXPIRE_HOLD":
        return core.expireBookingHold(
          booking,
          input.currentInstant ?? input.expiredInstant,
        );
      case "NO_SHOW":
        return core.markBookingNoShow(
          booking,
          input.currentInstant ?? input.noShowInstant,
        );
      case "REJECT":
        return core.rejectBooking(booking, input.rejectedInstant);
      case "RELEASE_HOLD":
        return core.releaseBookingHold(booking, input.releasedInstant);
      case "RESCHEDULE":
      case "REASSIGN":
        return core.rescheduleBooking(booking, input);
      case "SATISFY_REQUIREMENT":
        return core.satisfyBookingRequirement(booking, input);
      default:
        throw new TypeError(`Unsupported booking transition action: ${action}.`);
    }
  });
}

function transitionExecutor(core, typeormPackage, context, operation) {
  record(operation.input, "Reservation worker transition input");
  return () => typeormPackage.retryInventoryTransaction(
    () => typeormPackage.runTypeOrmBookingTransitionTransaction(
      dataSource,
      (manager) => runMutation(
        core,
        typeormPackage,
        context,
        operation,
        manager,
        async (activeManager) => {
          const repository = typeormPackage.createTypeOrmBookingTransitionRepository(
            dataSource,
            activeManager,
          );
          const transition = await transitionFrom(
            core,
            repository,
            context,
            operation,
          );
          return repository.apply(context, transition, operation.options ?? {});
        },
      ),
    ),
    operation.retryOptions ?? {},
  );
}

function seriesExecutor(core, typeormPackage, context, operation) {
  const plan = seriesPlanFrom(core, operation.plan);
  if (!Array.isArray(operation.bookings) || operation.bookings.length === 0) {
    throw new TypeError("Reservation worker series bookings must be nonempty.");
  }
  const bookings = Object.freeze(operation.bookings.map((booking) => (
    record(booking, "Reservation worker series booking")
  )));
  return () => typeormPackage.retryInventoryTransaction(
    () => typeormPackage.runTypeOrmBookingSeriesTransaction(
      dataSource,
      (manager) => runMutation(
        core,
        typeormPackage,
        context,
        operation,
        manager,
        async (activeManager) => {
          const options = await typeormPackage.prepareTypeOrmBookingSeriesCreate(
            dataSource,
            activeManager,
            context.organizationId,
            bookings,
          );
          return typeormPackage.createTypeOrmBookingSeriesRepository(
            dataSource,
            activeManager,
            options,
          ).create(context, { series: plan, bookings });
        },
      ),
    ),
    operation.retryOptions ?? {},
  );
}

function resourceProgressExecutor(core, typeormPackage, context, operation) {
  const mode = text(
    operation.mode,
    "Reservation worker resource progress mode",
  ).toUpperCase().replaceAll("-", "_");
  if (mode === "READ" || mode === "READ_SCHEDULE") {
    const ownerInput = operation.owner ?? operation.guard ?? operation.input;
    const ownerRecord = record(ownerInput, "Reservation worker schedule owner");
    const owner = core.createScheduleOwnerReference({
      kind: ownerRecord.kind ?? "RESOURCE",
      ownerId: ownerRecord.ownerId ?? ownerRecord.targetId ?? ownerRecord.resourceId,
    });
    const repository = typeormPackage.createTypeOrmScheduleRepository(dataSource);
    return () => repository.find(context, owner);
  }
  if (mode === "WRITE" || mode === "RESERVE") {
    const input = core.createOnDemandReservationInput(operation.input);
    const repository = typeormPackage.createTypeOrmOnDemandInventoryRepository(
      dataSource,
      operation.retryOptions ?? {},
    );
    return () => repository.reserve(context, input);
  }
  if (mode === "HOLD") {
    return transitionExecutor(core, typeormPackage, context, {
      ...operation,
      action: "START",
      kind: "transition",
    });
  }
  if (mode === "FIND" || mode === "FIND_BOOKING") {
    const input = record(operation.input, "Reservation worker booking lookup");
    const bookingId = text(
      input.bookingId,
      "Reservation worker booking identifier",
    );
    return () => typeormPackage.runTypeOrmBookingTransitionTransaction(
      dataSource,
      (manager) => typeormPackage.createTypeOrmBookingTransitionRepository(
        dataSource,
        manager,
      ).findById(context, bookingId),
    );
  }
  throw new TypeError(`Unsupported resource progress mode: ${mode}.`);
}

function operationExecutor(core, typeormPackage, context, suppliedOperation) {
  const operation = record(suppliedOperation, "Reservation worker operation");
  const kind = text(
    operation.kind,
    "Reservation worker operation kind",
  ).toLowerCase().replaceAll("_", "-");
  switch (kind) {
    case "finite-occurrence":
    case "occurrence-reserve": {
      const input = core.createOccurrenceReservationInput(operation.input);
      const repository = typeormPackage.createTypeOrmOccurrenceInventoryRepository(
        dataSource,
        operation.retryOptions ?? {},
      );
      return () => repository.reserve(context, input);
    }
    case "on-demand":
    case "ondemand-reserve":
    case "on-demand-reserve": {
      const input = core.createOnDemandReservationInput(operation.input);
      const repository = typeormPackage.createTypeOrmOnDemandInventoryRepository(
        dataSource,
        operation.retryOptions ?? {},
      );
      return () => repository.reserve(context, input);
    }
    case "booking-transition":
    case "transition":
      return transitionExecutor(core, typeormPackage, context, operation);
    case "series-create":
      return seriesExecutor(core, typeormPackage, context, operation);
    case "read-progress":
    case "resource-progress":
      return resourceProgressExecutor(core, typeormPackage, context, operation);
    default:
      throw new TypeError(`Unsupported reservation worker operation: ${kind}.`);
  }
}

async function run(message) {
  if (active) {
    throw new TypeError("Reservation contention worker accepts one run message.");
  }
  active = true;
  const input = record(message, "Reservation contention worker message");
  try {
    vite = await createServer({
      appType: "custom",
      logLevel: "silent",
      root: repositoryRoot,
      resolve: {
        alias: [{ find: /^@reserbase\/core$/, replacement: coreSource }],
      },
      server: { middlewareMode: true },
    });
    const [core, typeormPackage] = await Promise.all([
      vite.ssrLoadModule("/packages/core/src/index.ts"),
      vite.ssrLoadModule("/packages/typeorm/src/index.ts"),
    ]);
    const namespace = typeormPackage.createDatabaseNamespace(
      record(input.namespace, "Reservation worker namespace"),
    );
    const configuration = typeormPackage.createReserbaseDataSourceConfiguration(
      namespace,
    );
    dataSource = new DataSource({
      ...record(input.dataSourceOptions, "Reservation worker DataSource options"),
      entities: [...configuration.entities],
      migrations: [...configuration.migrations],
      synchronize: configuration.synchronize,
    });
    await dataSource.initialize();
    databaseTimeReads = useFixedDatabaseTime(
      dataSource,
      text(input.databaseTimeInstant, "Reservation worker database time"),
    );
    report("initialized");
    const context = contextFrom(core, input.context);
    const execute = operationExecutor(core, typeormPackage, context, input.operation);
    report("operation-ready", {
      operation: input.operation.kind,
    });
    await waitForRelease();
    const outcome = await execute();
    report("result", {
      databaseTimeReads: databaseTimeReads(),
      outcome: jsonValue(outcome),
    });
  } catch (error) {
    let core;
    try {
      core = vite === undefined
        ? undefined
        : await vite.ssrLoadModule("/packages/core/src/index.ts");
    } catch {
      core = undefined;
    }
    report("failure", {
      code: core === undefined ? "UNKNOWN" : errorCode(core, error),
      databaseTimeReads: databaseTimeReads(),
      error: errorMessage(error),
    });
    process.exitCode = 1;
  } finally {
    await close();
    if (process.connected) {
      process.disconnect();
    }
  }
}

process.on("message", (message) => {
  if (message?.type === "release" || message?.type === "start") {
    release();
    return;
  }
  if (message?.type === "run") {
    void run(message);
  }
});

process.on("disconnect", () => {
  rejectRelease(new Error("Reservation contention worker parent disconnected."));
  void close().finally(() => process.exit());
});

process.on("uncaughtException", (error) => {
  report("failure", { code: "UNKNOWN", error: errorMessage(error) });
  void close().finally(() => process.exit(1));
});

process.on("unhandledRejection", (error) => {
  report("failure", { code: "UNKNOWN", error: errorMessage(error) });
  void close().finally(() => process.exit(1));
});
