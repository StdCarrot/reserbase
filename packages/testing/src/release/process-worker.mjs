import { spawn } from "node:child_process";
import { join } from "node:path";

const port = Number(process.argv[2]);
if (process.argv.length !== 3 || !Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new TypeError("The release worker requires a loopback port.");
}

const next = join(process.cwd(), "node_modules", "next", "dist", "bin", "next");
const runtimeProof = `data:text/javascript,${encodeURIComponent(`
process.stdout.write("Reserbase release child " + JSON.stringify({
  pid: process.pid,
  node: process.versions.node,
  abi: process.versions.modules,
}) + "\\n");
`)}`;

// Next can change its process title. The supervisor keeps the inherited
// ownership token visible and leaves termination of the group to its owner.
process.on("SIGTERM", () => {});
process.on("SIGINT", () => {});
const child = spawn(process.execPath, [
  "--import", runtimeProof,
  next, "start", "--hostname", "127.0.0.1", "--port", String(port),
], { stdio: "inherit" });
child.once("error", (error) => {
  process.stderr.write(error.message + "\n");
  process.exitCode = 1;
});
child.once("exit", (code) => { process.exitCode = code ?? 1; });
