import {
  createReserbase,
  type AuthAdapter,
  type ProbeResult,
  type ReserbaseConfig,
} from "@reserbase/core";
import { createNextReserbase } from "@reserbase/next";
import {
  createPublicMountPaths,
  createReserbaseServer,
} from "@reserbase/server";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
} from "@reserbase/typeorm";
import { DataSource } from "typeorm";

const scenario = "academy";
const dataSourceKey = Symbol.for("@reserbase/example-academy/data-source/0.0.0");
const compositionKey = Symbol.for("@reserbase/example-academy/composition/0.0.0");
const initializationKey = Symbol.for("@reserbase/example-academy/initialization/0.0.0");
const globals = globalThis as typeof globalThis & { [key: symbol]: unknown };

function available(): ProbeResult {
  return Object.freeze({
    components: Object.freeze([
      Object.freeze({ name: `${scenario}-database`, status: "available" as const }),
    ]),
  });
}

function createDataSource() {
  const namespace = createDatabaseNamespace({
    dialect: "sqlite",
    tablePrefix: process.env.RESERBASE_DATABASE_NAMESPACE ?? "academy_",
  });
  const configuration = createReserbaseDataSourceConfiguration(namespace);
  return new DataSource({
    type: "better-sqlite3",
    database: process.env.RESERBASE_DATABASE_PATH ?? ":memory:",
    entities: [...configuration.entities],
    migrations: [...configuration.migrations],
    synchronize: configuration.synchronize,
  });
}

function getDataSource() {
  return (globals[dataSourceKey] ??= createDataSource()) as DataSource;
}

async function initializeDataSource() {
  const dataSource = getDataSource();
  if (dataSource.isInitialized) {
    return dataSource;
  }
  const existing = globals[initializationKey];
  if (existing !== undefined) {
    return existing as Promise<DataSource>;
  }
  const initialization = (async () => {
    await dataSource.initialize();
    await dataSource.runMigrations();
    return dataSource;
  })();
  const owned = initialization.finally(() => {
    if (globals[initializationKey] === owned) {
      delete globals[initializationKey];
    }
  });
  globals[initializationKey] = owned;
  return owned;
}

const anonymousAuth = Object.freeze({
  managementCapabilities: Object.freeze([]),
  async resolve() {
    return Object.freeze({
      principal: Object.freeze({ kind: "anonymous" as const }),
      permissions: Object.freeze([]),
    });
  },
  async revokeSession() {},
}) satisfies AuthAdapter;

function createComposition() {
  const dataSource = getDataSource();
  const probe = {
    async check() {
      return dataSource.isInitialized
        ? available()
        : { components: [{
            name: `${scenario}-database`,
            status: "unavailable" as const,
            errorCode: "DATABASE_NOT_INITIALIZED",
          }] };
    },
  };
  const config = Object.freeze({
    authAdapter: anonymousAuth,
    requestEnvironment: {
      async resolve(request: Request) {
        return {
          locale: request.headers.get("accept-language")?.split(",")[0] ?? "en",
          timeZone: "UTC",
          requestId: request.headers.get("x-request-id") ?? crypto.randomUUID(),
        };
      },
    },
    healthProbe: probe,
    readinessProbe: probe,
  }) satisfies ReserbaseConfig;
  const core = createReserbase(config);
  const publicMountPaths = createPublicMountPaths();
  const server = createReserbaseServer({
    core,
    dataSource,
    publicMountPaths,
    initializeDataSource,
  });
  return Object.freeze({
    core,
    dataSource,
    next: createNextReserbase({ server }),
    publicMountPaths,
    server,
  });
}

export const academyComposition = (
  globals[compositionKey] ??= createComposition()
) as ReturnType<typeof createComposition>;
export const academyReserbase = academyComposition.next;
