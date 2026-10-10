import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

const [statePath, temporaryDirectory, behavior = "exit", exitCodeText = "0"] =
  process.argv.slice(2);

if (statePath === undefined || temporaryDirectory === undefined) {
  throw new TypeError("The verification process fixture requires state and temporary paths.");
}

const listenerSource = String.raw`
const { writeFileSync } = require("node:fs");
const http = require("node:http");
const markerPath = process.argv[1];
const server = http.createServer((_request, response) => response.end("owned"));
process.on("SIGINT", () => {});
process.on("SIGTERM", () => {});
server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  writeFileSync(markerPath, "listener-active");
  if (typeof process.send === "function") {
    process.send({ pid: process.pid, port: address.port });
  }
});
`;

const listener = spawn(
  process.execPath,
  ["--eval", listenerSource, join(temporaryDirectory, "listener.marker")],
  {
    detached: process.platform !== "win32",
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  },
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
  throw new TypeError("The nested listener did not report its identity.");
}

const pid = Number(ready.pid);
const port = Number(ready.port);
const processGroupId = process.platform === "win32" ? pid : pid;
const registryDirectory = process.env.RESERBASE_VERIFICATION_PROCESS_REGISTRY;

if (registryDirectory !== undefined) {
  const id = randomUUID();
  const entry = {
    command: `${process.execPath} --eval <nested-listener>`,
    cwd: process.cwd(),
    id,
    listeners: [`http://127.0.0.1:${port}`],
    ownerPath: [
      ...JSON.parse(process.env.RESERBASE_VERIFICATION_PROCESS_ANCESTRY ?? "[]"),
      id,
    ],
    ownerToken: process.env.RESERBASE_VERIFICATION_PROCESS_TOKEN,
    parentId: process.env.RESERBASE_VERIFICATION_PROCESS_OWNER ?? null,
    pid,
    processGroupId,
    processStartIdentity: execFileSync(
      "ps",
      ["-o", "lstart=", "-p", String(pid)],
      { encoding: "utf8" },
    ).trim(),
    registeredAt: Date.now(),
    temporaryPaths: [temporaryDirectory],
    treeRootId: process.env.RESERBASE_VERIFICATION_PROCESS_TREE_ROOT,
  };
  await mkdir(registryDirectory, { recursive: true });
  const pendingPath = join(registryDirectory, `.${id}.${process.pid}.tmp`);
  await writeFile(pendingPath, JSON.stringify(entry), { flag: "wx" });
  await rename(pendingPath, join(registryDirectory, `${id}.json`));
}

await writeFile(statePath, JSON.stringify({
  listenerPid: pid,
  listenerProcessGroupId: processGroupId,
  outerPid: process.pid,
  outerProcessGroupId: process.platform === "win32" ? process.pid : process.pid,
  port,
}));

listener.disconnect();
listener.unref();
process.stdout.write("fixture-ready\n");

if (behavior === "exit") {
  process.exit(Number(exitCodeText));
}

setInterval(() => {}, 1_000);
