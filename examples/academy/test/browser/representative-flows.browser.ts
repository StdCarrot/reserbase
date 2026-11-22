import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const verifier = fileURLToPath(new URL("../../../../scripts/verify-representative-scenarios.mjs", import.meta.url));
const result = spawnSync(process.execPath, [
  verifier,
  "--implementation", "academy",
  "--target", "postgres",
  "--surface", "browser",
  ...process.argv.slice(2),
], { stdio: "inherit" });

if (result.error !== undefined) throw result.error;
process.exitCode = result.status ?? 1;
