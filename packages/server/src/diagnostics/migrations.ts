import { boundedOperationalCheck } from "./health.js";

export interface MigrationCounts {
  readonly applied: number;
  readonly pending: number;
}

export interface MigrationDiagnosticsConfig {
  readonly dialect: "postgres" | "mysql" | "sqlite";
  check(signal: AbortSignal): MigrationCounts | PromiseLike<MigrationCounts>;
}

export type MigrationDiagnostics = Readonly<{
  dialect?: MigrationDiagnosticsConfig["dialect"];
  warnings: readonly "SQLITE_SINGLE_NODE_ONLY"[];
}> & (
  | (MigrationCounts & { readonly status: "current" | "pending" })
  | Readonly<{
      status: "unavailable";
      errorCode: "MIGRATION_CHECK_FAILED" | "MIGRATION_CHECK_TIMEOUT" | "MIGRATION_CHECK_NOT_CONFIGURED";
    }>
);

export function resolveMigrationDiagnostics(input: MigrationDiagnosticsConfig | undefined) {
  if (input === undefined) return undefined;
  if (input === null || typeof input !== "object"
    || !["postgres", "mysql", "sqlite"].includes(input.dialect)
    || typeof input.check !== "function") {
    throw new TypeError("Migration diagnostics configuration is invalid");
  }
  return Object.freeze({ dialect: input.dialect, check: input.check.bind(input) });
}

export function createMigrationDiagnosticsCheck(config?: MigrationDiagnosticsConfig) {
  const common = {
    ...(config === undefined ? {} : { dialect: config.dialect }),
    warnings: config?.dialect === "sqlite" ? ["SQLITE_SINGLE_NODE_ONLY"] as const : [],
  };
  if (config === undefined) {
    return async (): Promise<MigrationDiagnostics> => ({
      ...common,
      status: "unavailable",
      errorCode: "MIGRATION_CHECK_NOT_CONFIGURED",
    });
  }
  return boundedOperationalCheck<MigrationDiagnostics>(async (signal) => {
    const { applied, pending } = await config.check(signal);
    if (!Number.isSafeInteger(applied) || applied < 0
      || !Number.isSafeInteger(pending) || pending < 0) {
      throw new TypeError("Migration counts are invalid");
    }
    return {
      ...common,
      status: pending === 0 ? "current" : "pending",
      applied,
      pending,
    };
  }, (reason) => ({
    ...common,
    status: "unavailable",
    errorCode: reason === "timeout" ? "MIGRATION_CHECK_TIMEOUT" : "MIGRATION_CHECK_FAILED",
  }));
}
