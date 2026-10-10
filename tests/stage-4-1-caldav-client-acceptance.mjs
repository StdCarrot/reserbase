import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { runCalDavProfileAcceptance } from "./stage-4-2-caldav-profile-acceptance.mjs";

const executeFile = promisify(execFile);
const repositoryRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

export function parseCalDavAcceptanceArguments(arguments_) {
  if (arguments_.length !== 1 || arguments_[0] !== "--self-test") {
    throw new TypeError(
      arguments_.includes("--self-test")
        ? "Unknown argument: the CalDAV runner supports only --self-test."
        : "The CalDAV runner requires the --self-test mode.",
    );
  }
  return new Map([["self-test", "1"]]);
}

async function selfTest() {
  await executeFile("pnpm", ["--filter", "@reserbase/testing", "build"], {
    cwd: repositoryRoot,
  });
  await executeFile("pnpm", ["--filter", "@reserbase/reference-next", "build"], {
    cwd: repositoryRoot,
  });
  const temporaryDirectory = await mkdtemp(
    join(tmpdir(), "reserbase-stage-4-1-self-test-"),
  );
  try {
    const { result } = await runCalDavProfileAcceptance({
      environment: {
        RESERBASE_STAGE4_2_COMMIT: "1234567890abcdef1234567890abcdef12345678",
      },
      evidenceDirectory: join(temporaryDirectory, "evidence"),
    });
    if (result.profileResultIds.length !== 3 || result.status !== "pass") {
      throw new Error("CalDAV acceptance runner self-test did not validate.");
    }
    process.stdout.write(`${JSON.stringify({
      caseId: "M4.1-T04-CALDAV-CLIENT-RUNNER-SELF-TEST",
      profiles: result.profileResultIds.map((id) => id.split(":")[1]),
      status: "pass",
    })}\n`);
  } finally {
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
}

if (
  process.argv[1] !== undefined
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  parseCalDavAcceptanceArguments(process.argv.slice(2));
  await selfTest();
}
