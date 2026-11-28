import { writeFile } from "node:fs/promises";

import { startProductionHost } from "../../packages/testing/dist/index.js";

const [statePath, temporaryDirectoryRoot, behavior = "wait"] = process.argv.slice(2);
if (statePath === undefined || temporaryDirectoryRoot === undefined) {
  throw new TypeError("The production-host fixture requires state and temporary paths.");
}

const host = await startProductionHost({
  buildCommand: {
    command: process.execPath,
    args: [
      "--eval",
      "require('node:fs').writeFileSync(process.env.RESERBASE_DATABASE_PATH,'');setTimeout(()=>process.exit(0),50)",
    ],
  },
  packageDirectory: process.cwd(),
  scenario: "verification-interruption",
  shutdownTimeoutMs: 100,
  startCommand: () => ({
    command: process.execPath,
    args: [
      "--eval",
      [
        "const http=require('node:http')",
        "const server=http.createServer((request,response)=>{",
        "if(request.url==='/api/reserbase/health/live'){response.writeHead(200);response.end('ok');return}",
        "response.writeHead(404);response.end()})",
        "server.listen(Number(process.env.PORT),'127.0.0.1')",
        "process.on('SIGTERM',()=>{})",
      ].join(";"),
    ],
  }),
  temporaryDirectoryRoot,
});

await writeFile(statePath, JSON.stringify({
  listenerPid: host.pid,
  listenerProcessGroupId: host.processGroupId,
  outerPid: process.pid,
  outerProcessGroupId: process.pid,
  port: host.port,
  temporaryDirectory: host.temporaryDirectory,
}));
process.stdout.write("production-host-ready\n");

if (behavior === "exit") {
  process.exit(0);
}

setInterval(() => {}, 1_000);
