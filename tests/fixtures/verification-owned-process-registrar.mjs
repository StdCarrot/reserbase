import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";

import { startOwnedProcess } from "../../packages/testing/dist/index.js";

const [statePath, childStatePath, temporaryDirectory, behavior, signalMode] =
  process.argv.slice(2);

if (
  statePath === undefined
  || childStatePath === undefined
  || temporaryDirectory === undefined
  || ![
    "pause-before-commit",
    "pause-before-commit-multiple",
    "registered",
    "registered-multiple",
  ].includes(behavior)
  || !["caller", "caller-sigint", "managed"].includes(signalMode)
) {
  throw new TypeError("Owned-process registrar fixture arguments are invalid.");
}

const port = await new Promise((resolvePort, rejectPort) => {
  const reservation = createServer();
  reservation.once("error", rejectPort);
  reservation.listen(0, "127.0.0.1", () => {
    const address = reservation.address();
    if (address === null || typeof address === "string") {
      rejectPort(new Error("Registrar fixture listener reservation failed."));
      return;
    }
    reservation.close((error) => {
      if (error === undefined) resolvePort(address.port);
      else rejectPort(error);
    });
  });
});

async function waitForChildState() {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      return JSON.parse(await readFile(childStatePath, "utf8"));
    } catch (error) {
      if (
        typeof error !== "object"
        || error === null
        || !("code" in error)
        || error.code !== "ENOENT"
      ) {
        throw error;
      }
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
  throw new Error("Registrar fixture child did not publish readiness.");
}

const extra = behavior === "registered-multiple"
  ? spawn(process.execPath, ["--eval", "setInterval(() => {}, 1000)"], {
      detached: true,
      env: process.env,
      stdio: "ignore",
    })
  : undefined;

async function publish(entry) {
  const childState = await waitForChildState();
  await writeFile(statePath, JSON.stringify({
    childPid: entry.pid,
    childProcessGroupId: entry.processGroupId,
    port,
    registrarPid: process.pid,
    temporaryDirectory,
    ...childState,
    ...(extra === undefined ? {} : {
      extraPid: extra.pid,
      extraProcessGroupId: extra.pid,
    }),
  }));
  process.stdout.write("registrar-ready\n");
}

const childArguments = [
  "--eval",
  [
    "const fs=require('node:fs')",
    "const {spawn}=require('node:child_process')",
    "const http=require('node:http')",
    behavior === "registered-multiple"
      ? "process.on('SIGTERM',()=>process.exit(0))"
      : "process.on('SIGTERM',()=>{})",
    "const extra=process.argv[3]==='multiple'?spawn(process.execPath,['--eval',\"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)\"],{detached:true,env:process.env,stdio:'ignore'}):undefined",
    "const server=http.createServer((_request,response)=>response.end('ready'))",
    "server.listen(Number(process.argv[1]),'127.0.0.1',()=>fs.writeFileSync(process.argv[2],JSON.stringify({listenerPid:process.pid,...(extra===undefined?{}:{extraPid:extra.pid,extraProcessGroupId:extra.pid})})))",
    "setInterval(()=>{},1000)",
  ].join(";"),
  String(port),
  childStatePath,
  behavior === "pause-before-commit-multiple" ? "multiple" : "single",
];

const dependencies = behavior.startsWith("pause-before-commit") ? {
  async beforeRegistryCommit(entry) {
    await publish(entry);
    await new Promise(() => undefined);
  },
} : undefined;

const owned = await startOwnedProcess({
  args: childArguments,
  command: process.execPath,
  cwd: process.cwd(),
  environment: process.env,
  listenerPaths: [`http://127.0.0.1:${port}`],
  processSignalHandling: signalMode,
  shutdownTimeoutMs: 50,
  temporaryPaths: [temporaryDirectory],
}, dependencies);

if (behavior.startsWith("registered")) await publish(owned);
await new Promise(() => undefined);
