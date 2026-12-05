#!/usr/bin/env node
import { parseArgs } from "node:util";

import { check } from "./commands/check.js";
import { compatibility, requireHostCli } from "./commands/compatibility.js";
import { applyInstallation, planInstallation } from "./commands/init.js";
import { migrate } from "./commands/migrate.js";

const usage = `Usage:
  reserbase init [--root DIRECTORY] [--dry-run | --apply REVIEW]
  reserbase check [--root DIRECTORY]
  reserbase compatibility [--root DIRECTORY]
  reserbase migrate [--root DIRECTORY] [--dry-run | --apply]
`;

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === undefined || command === "--help") {
    process.stdout.write(usage);
    return;
  }
  if (!["init", "check", "compatibility", "migrate"].includes(command)) {
    throw new Error("Unknown command. Run reserbase --help.");
  }

  const { values } = parseArgs({
    args,
    options: {
      root: { type: "string", default: process.cwd() },
      ...(command === "init" ? { apply: { type: "string" as const } } : {}),
      ...(command === "migrate" ? { apply: { type: "boolean" as const } } : {}),
      ...(command === "init" || command === "migrate"
        ? { "dry-run": { type: "boolean" as const } }
        : {}),
    },
  });
  const root = String(values.root);
  if (values.apply !== undefined && values["dry-run"]) {
    throw new Error("Use either --apply or --dry-run.");
  }
  if (typeof values.apply === "string" || values.apply === true) await requireHostCli(root);

  if (command === "init") {
    if (typeof values.apply === "string") {
      const count = await applyInstallation(root, values.apply);
      process.stdout.write(count === 0 ? "No installation changes.\n" : `Applied ${count} installation changes.\n`);
      return;
    }
    const proposal = await planInstallation(root);
    process.stdout.write(proposal.diff === "" ? "No installation changes.\n"
      : `${proposal.diff}\nReview: ${proposal.review}\n`);
    return;
  }

  const report = command === "check" ? await check(root)
    : command === "compatibility" ? await compatibility(root)
    : await migrate(root, { apply: values.apply === true });
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  if ("ok" in report && !report.ok) process.exitCode = 1;
}

main().catch((error: unknown) => {
  process.stderr.write((error instanceof Error ? error.message : "Reserbase command failed.") + "\n");
  process.exitCode = 1;
});
