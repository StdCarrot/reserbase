import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const packageDirectory = fileURLToPath(new URL("../..", import.meta.url));
const status = await new Promise<number | null>((resolve, reject) => {
  const child = spawn("pnpm", ["exec", "vitest", "run", "--config", "package.json", "test/production-rows.test.ts"], {
    cwd: packageDirectory,
    env: { ...process.env, RESERBASE_ACADEMY_BROWSER: "1" },
    stdio: "inherit",
  });
  child.once("error", reject);
  child.once("close", resolve);
});
process.exitCode = status ?? 1;
