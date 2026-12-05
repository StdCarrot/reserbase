import { checkCompatibility, type CompatibilityReport } from "./compatibility.js";
import { loadConfig } from "../config/load-config.js";

export interface InstallationCheckReport {
  readonly ok: boolean;
  readonly missingEnvironment: readonly string[];
  readonly database: Readonly<{
    dialect: "postgres" | "mysql" | "sqlite";
    namespaceStrategy: "schema" | "database" | "prefix";
  }>;
  readonly warnings: readonly "SQLITE_SINGLE_NODE"[];
  readonly compatibility: CompatibilityReport;
}

export async function check(
  root: string,
  { env = process.env, nodeVersion }: Readonly<{
    env?: NodeJS.ProcessEnv;
    nodeVersion?: string;
  }> = {},
): Promise<InstallationCheckReport> {
  const config = await loadConfig(root);
  const { dialect, strategy } = config.database.namespace;
  const caEnv = config.database.mysqlTls?.caEnv;
  const missingEnvironment = [...new Set([config.database.connectionEnv, ...(caEnv ? [caEnv] : []), ...config.requiredEnv])]
    .filter((name) => !env[name]?.trim());
  const compatibility = await checkCompatibility(root, config, nodeVersion);
  return Object.freeze({
    ok: missingEnvironment.length === 0 && compatibility.ok,
    missingEnvironment: Object.freeze(missingEnvironment),
    database: Object.freeze({ dialect, namespaceStrategy: strategy }),
    warnings: Object.freeze(dialect === "sqlite" ? ["SQLITE_SINGLE_NODE"] as const : [] as const),
    compatibility,
  });
}
