import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const [statePath] = process.argv.slice(2);
if (statePath === undefined) {
  throw new TypeError("Pre-identity fixture state path is required.");
}

process.on("SIGTERM", () => undefined);
const extra = spawn(
  process.execPath,
  ["--eval", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],
  {
    detached: true,
    env: process.env,
    stdio: "ignore",
  },
);
if (extra.pid === undefined) {
  throw new Error("Pre-identity fixture could not spawn its detached process.");
}
writeFileSync(statePath, JSON.stringify({
  extraPid: extra.pid,
  extraProcessGroupId: extra.pid,
  rootPid: process.pid,
  rootProcessGroupId: process.pid,
}));
setInterval(() => undefined, 1_000);
