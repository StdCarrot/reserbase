import { command, withDatabases } from "./verify-representative-scenarios.mjs";

const args = [
  "--dir", "examples/auto-service", "exec", "vitest", "run",
  "--root", ".", "--config", "package.json", "test/extension-contract.test.ts",
  ...process.argv.slice(2),
];

try {
  const configured = ["POSTGRES", "MYSQL"].map((engine) => Boolean(
    process.env[`RESERBASE_${engine}_HOST`] || process.env[`RESERBASE_${engine}_PORT`],
  ));
  if (configured.every(Boolean)) {
    await command("pnpm", args);
  } else if (configured.some(Boolean)) {
    throw new Error("Configure both PostgreSQL and MySQL test endpoints or leave both unset for isolated Docker fixtures.");
  } else {
    await withDatabases(["postgres", "mysql"], ({ project, service, state }) => {
      if (state === "ready") process.stdout.write(`Example extension fixture: ${service} ready in ${project}\n`);
      if (state === "removed") process.stdout.write(`Example extension fixture removed: ${project}\n`);
    }, ({ environment }) => command("pnpm", args, environment));
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Example extension verification failed.");
  process.exitCode = 1;
}
