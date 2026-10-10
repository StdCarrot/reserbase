import { execFileSync, spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

const [statePath, temporaryDirectory] = process.argv.slice(2);
if (statePath === undefined || temporaryDirectory === undefined) {
  throw new TypeError("The same-group fixture requires state and temporary paths.");
}

const listenerSource = String.raw`
const { writeFileSync } = require("node:fs");
const http = require("node:http");
const server = http.createServer((_request, response) => response.end("same-group"));
process.on("SIGINT", () => {});
process.on("SIGTERM", () => {});
server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  writeFileSync(process.argv[1], "listener-active");
  process.send?.({ pid: process.pid, port: address.port });
});
`;

const listener = spawn(
  process.execPath,
  ["--eval", listenerSource, join(temporaryDirectory, "listener.marker")],
  { stdio: ["ignore", "ignore", "ignore", "ipc"] },
);
const ready = await new Promise((resolveReady, rejectReady) => {
  listener.once("error", rejectReady);
  listener.once("message", resolveReady);
});
if (
  typeof ready !== "object"
  || ready === null
  || !("pid" in ready)
  || !("port" in ready)
) {
  throw new TypeError("The same-group listener did not report its identity.");
}
const listenerPid = Number(ready.pid);
const listenerProcessGroupId = Number(execFileSync(
  "ps",
  ["-o", "pgid=", "-p", String(listenerPid)],
  { encoding: "utf8" },
).trim());
await writeFile(statePath, JSON.stringify({
  listenerPid,
  listenerProcessGroupId,
  outerPid: process.pid,
  outerProcessGroupId: Number(execFileSync(
    "ps",
    ["-o", "pgid=", "-p", String(process.pid)],
    { encoding: "utf8" },
  ).trim()),
  port: Number(ready.port),
}));
listener.disconnect();
listener.unref();
process.exit(0);
