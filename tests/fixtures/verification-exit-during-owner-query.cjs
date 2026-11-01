const { execFileSync } = require("node:child_process");

const pid = Number(process.argv[2]);
process.kill(process.platform === "win32" ? pid : -pid, "SIGKILL");
const deadline = Date.now() + 1_000;
while (Date.now() < deadline) {
  let state;
  try {
    state = execFileSync("ps", ["-p", String(pid), "-o", "state="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch (error) {
    if (error.status === 1) process.exit(0);
    throw error;
  }
  if (state === "" || state.startsWith("Z")) process.exit(0);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
}
throw new Error("Test-owned process did not exit during the owner-token query");
