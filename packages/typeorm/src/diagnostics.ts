import { AsyncLocalStorage } from "node:async_hooks";

import type { DataSource } from "typeorm";

type DatabaseDialect = "sqlite" | "postgres" | "mysql";

export type TypeOrmMetric = Readonly<
  | {
      name: "inventory.lock_wait";
      value: number;
      unit: "ms";
      attributes: Readonly<{ dialect: DatabaseDialect }>;
    }
  | {
      name: "inventory.retry";
      value: 1;
      unit: "count";
      attributes: Readonly<{ dialect: DatabaseDialect }>;
    }
  | {
      name: "database.pool_saturation";
      value: 1;
      unit: "count";
      attributes: Readonly<{ dialect: Exclude<DatabaseDialect, "sqlite"> }>;
    }
>;

export type TypeOrmMetricSink = (metric: TypeOrmMetric) => void | Promise<void>;

interface Observation {
  active: boolean;
  readonly dataSource: DataSource;
  readonly dialect: DatabaseDialect;
  readonly metrics: TypeOrmMetric[];
}

const observations = new AsyncLocalStorage<Observation>();
const observedPools = new WeakSet<object>();
const maximumObservations = 256;

function databaseDialect(dataSource: DataSource): DatabaseDialect | undefined {
  switch (dataSource.options.type) {
    case "better-sqlite3": return "sqlite";
    case "postgres": return "postgres";
    case "mysql": return "mysql";
  }
}

function record(observation: Observation, metric: TypeOrmMetric) {
  if (observation.active && observation.metrics.length < maximumObservations) {
    observation.metrics.push(Object.freeze({
      ...metric,
      attributes: Object.freeze(metric.attributes),
    }) as TypeOrmMetric);
  }
}

function primaryPool(dataSource: DataSource, dialect: "postgres" | "mysql") {
  const driver = dataSource.driver as unknown as {
    master?: PostgreSqlPool;
    pool?: MySqlPool;
  };
  return dialect === "postgres" ? driver.master : driver.pool;
}

function activePoolObservation(pool: object, dialect: "postgres" | "mysql") {
  const observation = observations.getStore();
  if (!observation?.active || observation.dialect !== dialect) return undefined;
  try {
    if (primaryPool(observation.dataSource, dialect) === pool) return observation;
  } catch {
    // A pool diagnostic cannot affect acquisition.
  }
}

function recordPoolSaturation(observation: Observation, dialect: "postgres" | "mysql") {
  record(observation, {
    name: "database.pool_saturation",
    value: 1,
    unit: "count",
    attributes: { dialect },
  });
}

interface PostgreSqlPool {
  readonly idleCount: number;
  readonly totalCount: number;
  readonly waitingCount: number;
  readonly options: Readonly<{ max: number }>;
  connect(...arguments_: unknown[]): unknown;
}

interface MySqlPool {
  on(event: "enqueue", listener: () => void): unknown;
}

function waitingConnections(pool: PostgreSqlPool) {
  try {
    return pool.waitingCount;
  } catch {
    return undefined;
  }
}

function saturatedPostgreSqlQueueLength(pool: PostgreSqlPool) {
  try {
    const { idleCount, totalCount, waitingCount } = pool;
    const { max } = pool.options;
    // pg queues idle reuse until the next tick. Only an exhausted pool
    // without an idle client for this caller represents saturation.
    return Number.isSafeInteger(max) && max > 0
      && totalCount >= max && waitingCount >= idleCount
      ? waitingCount
      : undefined;
  } catch {
    return undefined;
  }
}

function observePrimaryPool(dataSource: DataSource, dialect: DatabaseDialect) {
  if (dialect === "postgres") {
    const pool = primaryPool(dataSource, dialect) as PostgreSqlPool | undefined;
    if (pool == null || typeof pool.connect !== "function" || observedPools.has(pool)) return;
    const connect = pool.connect;
    pool.connect = function (this: PostgreSqlPool, ...arguments_: unknown[]) {
      const observation = activePoolObservation(this, "postgres");
      const before = observation === undefined ? undefined : saturatedPostgreSqlQueueLength(this);
      const result = Reflect.apply(connect, this, arguments_);
      if (observation !== undefined && before !== undefined) {
        const after = waitingConnections(this);
        if (after !== undefined && after > before) {
          recordPoolSaturation(observation, "postgres");
        }
      }
      return result;
    };
    observedPools.add(pool);
  } else if (dialect === "mysql") {
    const pool = primaryPool(dataSource, dialect) as MySqlPool | undefined;
    if (pool == null || typeof pool.on !== "function" || observedPools.has(pool)) return;
    pool.on("enqueue", () => {
      const observation = activePoolObservation(pool, "mysql");
      if (observation !== undefined) recordPoolSaturation(observation, "mysql");
    });
    observedPools.add(pool);
  }
}

export async function withTypeOrmDiagnostics<T>(
  dataSource: DataSource,
  sink: TypeOrmMetricSink | undefined,
  run: () => Promise<T>,
): Promise<T> {
  if (sink === undefined) {
    return observations.getStore() === undefined ? run() : observations.exit(run);
  }
  const dialect = databaseDialect(dataSource);
  if (dialect === undefined) return observations.exit(run);
  const observation: Observation = { active: true, dataSource, dialect, metrics: [] };
  try {
    observePrimaryPool(dataSource, dialect);
  } catch {
    // Optional pool observation must not prevent normal acquisition.
  }
  try {
    return await observations.run(observation, run);
  } finally {
    observation.active = false;
    observations.exit(() => {
      for (const metric of observation.metrics) {
        try {
          void Promise.resolve(sink(metric)).catch(() => undefined);
        } catch {
          // Sinks run outside the database operation and cannot change its result.
        }
      }
    });
  }
}

export function observeInventoryRetry() {
  const observation = observations.getStore();
  if (observation === undefined) return;
  record(observation, {
    name: "inventory.retry",
    value: 1,
    unit: "count",
    attributes: { dialect: observation.dialect },
  });
}

export function startInventoryLockMeasurement(dataSource: DataSource) {
  const observation = observations.getStore();
  if (observation?.dataSource !== dataSource) return undefined;
  const started = performance.now();
  return () => record(observation, {
    name: "inventory.lock_wait",
    value: Math.max(0, performance.now() - started),
    unit: "ms",
    attributes: { dialect: observation.dialect },
  });
}

export async function measureInventoryLock<T>(
  dataSource: DataSource,
  acquire: () => Promise<T>,
): Promise<T> {
  const finish = startInventoryLockMeasurement(dataSource);
  if (finish === undefined) return acquire();
  try {
    return await acquire();
  } finally {
    finish();
  }
}
