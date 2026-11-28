import { createPublicMountPaths } from "@reserbase/server";

import type { InstallationConfig } from "../config/load-config.js";

export const defaultInstallation = {
  version: 1,
  mounts: createPublicMountPaths(),
  database: {
    namespace: { dialect: "sqlite" },
    connectionEnv: "RESERBASE_DATABASE_PATH",
  },
  adapters: { server: "./reserbase.server.js" },
};

function adapterImport(path: string) {
  return path.replace(/\.ts$/, "");
}

export function renderConfig(config: InstallationConfig, serverModule: string) {
  const server = JSON.stringify(adapterImport(serverModule));
  const database = config.adapters.database;
  return `import {
  createInstallationDataSource,
  createInstallationDiagnostics,
  resolveInstallationConfig,
} from "@reserbase/cli/runtime";
import { createNextReserbase } from "@reserbase/next";
import { createOperationalProbeBearerAccess, createReserbaseServer } from "@reserbase/server";
import { createServerConfig } from ${server};
${database === undefined ? "" : `import { databaseOptions } from ${JSON.stringify(adapterImport(database))};\n`}
import installationConfig from "./reserbase.config.json";

const config = resolveInstallationConfig(installationConfig);

function createInstallation() {
  const publicMountPaths = config.mounts;
  const dataSource = createInstallationDataSource(config${database === undefined ? "" : ", databaseOptions"});
  const diagnostics = createInstallationDiagnostics(dataSource);
  const hostInput = { dataSource, publicMountPaths, diagnostics };
  const host = createServerConfig(hostInput);
  let initialization: ReturnType<typeof dataSource.initialize> | undefined;

  const server = createReserbaseServer({
    migrationDiagnostics: diagnostics.migrationDiagnostics,
    operationalProbeAccess: createOperationalProbeBearerAccess(process.env.RESERBASE_OPERATIONAL_PROBE_TOKEN),
    ...host,
    publicMountPaths,
    dataSource,
    initializeDataSource() {
      if (dataSource.isInitialized) return Promise.resolve(dataSource);
      if (initialization === undefined) {
        initialization = dataSource.initialize().catch((error: unknown) => {
          initialization = undefined;
          throw error;
        });
      }
      return initialization;
    },
  });

  return createNextReserbase({ server });
}

const instances = globalThis as typeof globalThis & {
  [key: symbol]: ReturnType<typeof createInstallation> | undefined;
};
const instanceKey = Symbol.for("@reserbase/installation/" + process.cwd());

function mountedAt(request: Request, mountPath: string) {
  const pathname = new URL(request.url).pathname;
  return pathname === mountPath || pathname.startsWith(mountPath + "/");
}

export function isReserbaseApiRequest(request: Request) {
  return mountedAt(request, config.mounts.apiPath);
}

export function isReserbaseDavRequest(request: Request) {
  return mountedAt(request, config.mounts.caldavPath);
}

export function getReserbase() {
  return instances[instanceKey] ??= createInstallation();
}
`;
}

export const defaultServerAdapter = `import type { InstallationDiagnostics } from "@reserbase/cli/runtime";
import { createReserbase } from "@reserbase/core";
import type { PublicMountPaths, ReserbaseServerConfig } from "@reserbase/server";
import type { DataSource } from "typeorm";

// Supply the host authentication adapter and operation services here.
export function createServerConfig({ diagnostics }: {
  dataSource: DataSource;
  publicMountPaths: PublicMountPaths;
  diagnostics: InstallationDiagnostics;
}): Omit<ReserbaseServerConfig<DataSource>, "dataSource" | "publicMountPaths" | "initializeDataSource"> {
  return {
    core: createReserbase({
      authAdapter: {
        managementCapabilities: [],
        async resolve() {
          return { principal: { kind: "anonymous" }, permissions: [] };
        },
        async revokeSession() {},
      },
      requestEnvironment: {
        async resolve() {
          return { locale: "en", timeZone: "UTC", requestId: crypto.randomUUID() };
        },
      },
      healthProbe: {
        async check() {
          return { components: [{ name: "application", status: "available" }] };
        },
      },
      readinessProbe: diagnostics.readinessProbe,
    }),
  };
}
`;
