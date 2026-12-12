import { isAbsolute } from "node:path";

import type { ProbeResult } from "@reserbase/core";
import {
  REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
  type AuthInteractionRenderer,
  type ExtensionRegistry,
  type PublicBookingCreationPreparation,
} from "@reserbase/server";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  type DatabaseNamespace,
} from "@reserbase/typeorm";
import { DataSource, MigrationExecutor } from "typeorm";

import { createReferenceReserbase, type ReferenceReserbaseConfig, type ReferenceReserbaseHost } from "./create-reference-reserbase.js";
import { resolveReferenceCredentialProtectionKey } from "./credential-protection-key.js";
import { resolveReferenceIdentityConfiguration } from "./public-origin.js";

type Scenario = "meeting-room" | "auto-service" | "salon" | "clinic" | "museum" | "academy";

export interface ExampleProductionHostConfig {
  readonly scenario: Scenario;
  readonly env?: NodeJS.ProcessEnv;
  readonly extensions?: (namespace: DatabaseNamespace) => NonNullable<Parameters<typeof createReserbaseDataSourceConfiguration>[1]>;
  readonly extensionRegistry?: ExtensionRegistry | ((dataSource: DataSource) => ExtensionRegistry);
  readonly renderer?: AuthInteractionRenderer;
  readonly externalProviders?: ReferenceReserbaseConfig["externalProviders"];
  readonly permissionVersion?: ReferenceReserbaseConfig["permissionVersion"];
  readonly preparePublicCreation?: PublicBookingCreationPreparation;
  readonly schedulingCancellationReasons?: ReadonlySet<string>;
  readonly diagnostics?: ReferenceReserbaseConfig["diagnostics"];
  readonly configureDataSource?: (dataSource: DataSource) => void;
}

function resolveNamespace(scenario: Scenario, env: NodeJS.ProcessEnv): DatabaseNamespace {
  const name = env.RESERBASE_DATABASE_NAMESPACE ?? `${scenario.replace("-", "_")}_`;
  switch (env.RESERBASE_DATABASE_DIALECT ?? "sqlite") {
    case "postgres": return createDatabaseNamespace({ dialect: "postgres", schema: name });
    case "mysql": {
      const strategy = env.RESERBASE_DATABASE_NAMESPACE_STRATEGY ?? "prefix";
      if (strategy === "database" && env.RESERBASE_DATABASE_NAMESPACE !== undefined) {
        return createDatabaseNamespace({ dialect: "mysql", database: name });
      }
      if (strategy === "prefix") return createDatabaseNamespace({ dialect: "mysql", tablePrefix: name });
      throw new TypeError("The example MySQL namespace strategy is invalid.");
    }
    case "sqlite": return createDatabaseNamespace({ dialect: "sqlite", tablePrefix: name });
    default: throw new TypeError("The example database dialect is invalid.");
  }
}

function databaseUrl(env: NodeJS.ProcessEnv, dialect: "postgres" | "mysql") {
  const value = env.RESERBASE_DATABASE_URL;
  const protocol = value === undefined ? undefined : URL.parse(value)?.protocol;
  if (value === undefined || (dialect === "mysql"
    ? protocol !== "mysql:"
    : protocol !== "postgres:" && protocol !== "postgresql:")) {
    throw new TypeError("Set a database URL for the configured example database dialect.");
  }
  return value;
}

interface AcceptanceFixtureModule {
  readonly configureDataSource?: (dataSource: DataSource) => void;
  readonly configureHost?: (host: ExampleProductionHost) => void;
  readonly admissionLimit?: number;
}

function resolveAcceptanceFixture(
  env: NodeJS.ProcessEnv,
  publicOrigin: string,
): AcceptanceFixtureModule | undefined {
  const filename = env.RESERBASE_EXAMPLE_FIXTURE_MODULE;
  if (filename === undefined) return;
  const { hostname } = new URL(publicOrigin);
  if (
    env.RESERBASE_EXAMPLE_ACCEPTANCE !== "1"
    || !env.RESERBASE_DATABASE_NAMESPACE
    || (hostname !== "localhost" && hostname !== "127.0.0.1")
    || !isAbsolute(filename)
    || !filename.endsWith(".mjs")
  ) {
    throw new TypeError("A fixture module requires an isolated example acceptance deployment.");
  }
  // Load the fixture from the run-owned checkout at runtime. It is not part
  // of the built application and receives no request data.
  const require = process.getBuiltinModule("node:module")!.createRequire(filename);
  const fixture: unknown = require(filename);
  if (typeof fixture !== "object" || fixture === null) {
    throw new TypeError("The example fixture module is invalid.");
  }
  const { configureDataSource, configureHost, admissionLimit } = fixture as AcceptanceFixtureModule;
  if (
    (configureDataSource !== undefined && typeof configureDataSource !== "function")
    || (configureHost !== undefined && typeof configureHost !== "function")
    || (admissionLimit !== undefined && !Number.isSafeInteger(admissionLimit))
    || (configureHost === undefined && configureDataSource === undefined && admissionLimit === undefined)
  ) {
    throw new TypeError("The example fixture must export a valid configureDataSource, configureHost, or admissionLimit.");
  }
  return { configureDataSource, configureHost, admissionLimit };
}

export interface ExampleProductionHost extends ReferenceReserbaseHost {
  readonly namespace: DatabaseNamespace;
  initializeDataSource(): Promise<DataSource>;
  migrateDataSource(): Promise<DataSource>;
}

export function createExampleProductionHost(config: ExampleProductionHostConfig): ExampleProductionHost {
  const env = config.env ?? process.env;
  const namespace = resolveNamespace(config.scenario, env);
  const identityConfiguration = resolveReferenceIdentityConfiguration(env);
  const file = env.RESERBASE_DATABASE_PATH ?? ":memory:";
  if (
    (namespace.dialect !== "sqlite" || file !== ":memory:")
    && env.RESERBASE_CREDENTIAL_PROTECTION_KEY === undefined
  ) {
    throw new TypeError("A persistent example database requires a credential protection key.");
  }
  const storage = createReserbaseDataSourceConfiguration(namespace, config.extensions?.(namespace));
  const namespaceName = namespace.strategy === "schema" ? namespace.schema
    : namespace.strategy === "database" ? namespace.database
    : namespace.tablePrefix;
  const options = {
    ...storage,
    migrationsTableName: `${namespaceName}_migrations`,
  };
  const dataSource = namespace.dialect === "sqlite"
    ? new DataSource({ ...options, type: "better-sqlite3", database: file })
    : new DataSource({ ...options, type: namespace.dialect, url: databaseUrl(env, namespace.dialect) });
  config.configureDataSource?.(dataSource);
  const fixture = resolveAcceptanceFixture(env, identityConfiguration.publicOrigin);
  fixture?.configureDataSource?.(dataSource);
  let initializing: Promise<DataSource> | undefined;
  function initializeDataSource() {
    if (initializing !== undefined) return initializing;
    if (dataSource.isInitialized) return Promise.resolve(dataSource);
    initializing = dataSource.initialize().finally(() => { initializing = undefined; });
    return initializing;
  }

  let migrating: Promise<DataSource> | undefined;
  function migrateDataSource() {
    migrating ??= (async () => {
      await initializeDataSource();
      await dataSource.runMigrations();
      return dataSource;
    })().finally(() => { migrating = undefined; });
    return migrating;
  }

  async function checkMigrations(signal?: AbortSignal) {
    signal?.throwIfAborted();
    await initializeDataSource();
    await dataSource.query("SELECT 1");
    const pending = await new MigrationExecutor(dataSource).getPendingMigrations();
    signal?.throwIfAborted();
    return { applied: dataSource.migrations.length - pending.length, pending: pending.length };
  }

  async function checkReadiness(signal?: AbortSignal): Promise<ProbeResult> {
    try {
      const migrations = await checkMigrations(signal);
      if (migrations.pending === 0) {
        return { components: [{ name: "database", status: "available" }] };
      }
      return { components: [{
        name: "database", status: "unavailable", errorCode: "DATABASE_MIGRATIONS_PENDING",
      }] };
    } catch {
      return { components: [{
        name: "database", status: "unavailable", errorCode: "DATABASE_UNREACHABLE",
      }] };
    }
  }

  const extensionRegistry = typeof config.extensionRegistry === "function"
    ? config.extensionRegistry(dataSource)
    : config.extensionRegistry;
  const host = createReferenceReserbase({
    dataSource,
    initializeDataSource,
    checkReadiness,
    migrationDiagnostics: { dialect: namespace.dialect, check: checkMigrations },
    operationalProbeToken: env.RESERBASE_OPERATIONAL_PROBE_TOKEN,
    identityConfiguration,
    credentialProtectionKey: resolveReferenceCredentialProtectionKey(
      env.RESERBASE_CREDENTIAL_PROTECTION_KEY,
    ),
    externalProviders: config.externalProviders,
    permissionVersion: config.permissionVersion,
    extensionRegistry,
    expiredHoldActorPrincipalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
    preparePublicCreation: config.preparePublicCreation,
    schedulingCancellationReasons: config.schedulingCancellationReasons,
    browserSession: ["academy", "museum", "salon"].includes(config.scenario),
    diagnostics: config.diagnostics,
    rateLimit: fixture?.admissionLimit === undefined
      ? undefined : { admission: { limit: fixture.admissionLimit } },
    renderer: config.renderer,
    requestContext: { sessionCookieName: "__Host-reserbase_session" },
  });
  const example = Object.freeze({
    ...host,
    namespace,
    initializeDataSource,
    migrateDataSource,
  });
  fixture?.configureHost?.(example);
  return example;
}
