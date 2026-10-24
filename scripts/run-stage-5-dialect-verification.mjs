import { execFileSync } from "node:child_process";
import { createServer } from "node:net";

function selectedDialect(arguments_) {
  const index = arguments_.indexOf("--dialect");
  const value = index === -1 ? undefined : arguments_[index + 1];
  if (value !== "postgres" && value !== "mysql") {
    throw new TypeError("Use --dialect postgres or --dialect mysql.");
  }
  return value;
}

function availablePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new TypeError("Could not allocate a Stage 5 database port."));
        return;
      }
      server.close((error) => {
        if (error) reject(error);
        else resolve(address.port);
      });
    });
  });
}

function run(command, arguments_, environment = process.env) {
  execFileSync(command, arguments_, {
    cwd: process.cwd(),
    env: environment,
    stdio: "inherit",
  });
}

const dialect = selectedDialect(process.argv.slice(2));
const port = await availablePort();
const projectName = `reserbase-stage5-${dialect}-${process.pid}`;
const composeArguments = [
  "compose",
  "--file",
  "compose.compatibility.yaml",
  "--project-name",
  projectName,
];
const environment = {
  ...process.env,
  RESERBASE_POSTGRES_MEMORY_LIMIT: "384m",
  RESERBASE_MYSQL_MEMORY_LIMIT: "512m",
  ...(dialect === "postgres"
    ? { RESERBASE_POSTGRES_PORT: String(port) }
    : { RESERBASE_MYSQL_PORT: String(port) }),
};

run("pnpm", ["--filter", "@reserbase/core", "build"], environment);
run("pnpm", ["--filter", "@reserbase/typeorm", "build"], environment);
run("pnpm", ["--filter", "@reserbase/server", "build"], environment);

try {
  run("docker", [
    ...composeArguments,
    "up",
    "--detach",
    "--wait",
    dialect,
  ], environment);
  const commonVitestArguments = [
    "exec",
    "vitest",
    "run",
    "--project",
    "integration",
    "--no-file-parallelism",
  ];
  if (dialect === "postgres") {
    run("pnpm", [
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
      RESERBASE_STAGE5_DIALECT: "postgres",
      RESERBASE_STAGE5_CONCURRENCY_DIALECT: "postgres",
      RESERBASE_STAGE5_PROCESS_DIALECT: "postgres",
      RESERBASE_STAGE5_WAITLIST_VARIANT: "postgres",
      RESERBASE_STAGE5_REFERENCE_DIALECT: "postgres",
    });
  } else {
    run("pnpm", [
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
    run("pnpm", [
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
} finally {
  run("docker", [
    ...composeArguments,
    "down",
    "--volumes",
    "--remove-orphans",
  ], environment);
}
