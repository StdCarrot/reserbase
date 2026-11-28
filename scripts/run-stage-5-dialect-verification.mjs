import { withDatabases } from "./verify-representative-scenarios.mjs";
import { executeVerificationCommand } from "./verification-process.mjs";

function selectedDialect(arguments_) {
  const index = arguments_.indexOf("--dialect");
  const value = index === -1 ? undefined : arguments_[index + 1];
  if (value !== "postgres" && value !== "mysql") {
    throw new TypeError("Use --dialect postgres or --dialect mysql.");
  }
  return value;
}

const abort = new AbortController();
const interrupt = () => abort.abort(new Error("Delivery verification interrupted"));
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);

async function run(command, arguments_, environment = process.env) {
  abort.signal.throwIfAborted();
  const result = await executeVerificationCommand({
    command, arguments: arguments_, environment, cwd: process.cwd(), abortSignal: abort.signal,
    onStdout: (chunk) => process.stdout.write(chunk),
    onStderr: (chunk) => process.stderr.write(chunk),
  });
  if (result.exitCode !== 0 || result.cleanupDiagnostics.length !== 0) {
    throw new Error(`${command} delivery verification command failed`);
  }
}

const dialect = selectedDialect(process.argv.slice(2));
try {
  for (const name of ["core", "typeorm", "server"]) {
    await run("pnpm", ["--filter", `@reserbase/${name}`, "build"]);
  }
  await withDatabases([dialect], (record) => {
    process.stdout.write(JSON.stringify({ type: "delivery-resource", ...record }) + "\n");
  }, async ({ environment }) => {
    const commonVitestArguments = [
      "exec",
      "vitest",
      "run",
      "--project",
      "integration",
      "--no-file-parallelism",
    ];
    if (dialect === "postgres") {
      await run("pnpm", [
        ...commonVitestArguments,
        "packages/typeorm/test/outbox-schema.integration.test.ts",
        "packages/typeorm/test/notification-schema.integration.test.ts",
        "packages/typeorm/test/webhook-schema.integration.test.ts",
        "packages/typeorm/test/payment-schema.integration.test.ts",
        "packages/typeorm/test/stage-5-dialect-concurrency.integration.test.ts",
        "packages/typeorm/test/stage-5-process-recovery.integration.test.ts",
        "packages/server/test/payment-capture-postgres.integration.test.ts",
        "packages/server/test/waitlist-promotion-dialect.integration.test.ts",
        "apps/reference-next/test/delivery-service-principal-dialect.integration.test.ts",
      ], {
        ...environment,
        RESERBASE_STAGE5_DIALECT: "postgres",
        RESERBASE_STAGE5_CONCURRENCY_DIALECT: "postgres",
        RESERBASE_STAGE5_CAPTURE_POSTGRES: "1",
        RESERBASE_STAGE5_PROCESS_DIALECT: "postgres",
        RESERBASE_STAGE5_WAITLIST_VARIANT: "postgres",
        RESERBASE_STAGE5_REFERENCE_DIALECT: "postgres",
      });
    } else {
      await run("pnpm", [
        ...commonVitestArguments,
        "packages/typeorm/test/outbox-schema.integration.test.ts",
        "packages/typeorm/test/notification-schema.integration.test.ts",
        "packages/typeorm/test/webhook-schema.integration.test.ts",
        "packages/typeorm/test/payment-schema.integration.test.ts",
        "packages/typeorm/test/stage-5-dialect-concurrency.integration.test.ts",
        "packages/typeorm/test/stage-5-process-recovery.integration.test.ts",
        "packages/server/test/waitlist-promotion-dialect.integration.test.ts",
        "apps/reference-next/test/delivery-service-principal-dialect.integration.test.ts",
      ], {
        ...environment,
        RESERBASE_STAGE5_DIALECT: "mysql-database",
        RESERBASE_STAGE5_CONCURRENCY_DIALECT: "mysql",
        RESERBASE_STAGE5_PROCESS_DIALECT: "mysql",
        RESERBASE_STAGE5_WAITLIST_VARIANT: "mysql-database",
        RESERBASE_STAGE5_REFERENCE_DIALECT: "mysql",
      });
      await run("pnpm", [
        ...commonVitestArguments,
        "packages/typeorm/test/outbox-schema.integration.test.ts",
        "packages/typeorm/test/notification-schema.integration.test.ts",
        "packages/typeorm/test/webhook-schema.integration.test.ts",
        "packages/typeorm/test/payment-schema.integration.test.ts",
        "packages/server/test/waitlist-promotion-dialect.integration.test.ts",
      ], {
        ...environment,
        RESERBASE_STAGE5_DIALECT: "mysql-prefix",
        RESERBASE_STAGE5_WAITLIST_VARIANT: "mysql-prefix",
      });
    }
  }, { project: process.env.RESERBASE_DELIVERY_PROJECT, signal: abort.signal });
} finally {
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
}
