import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { promisify } from "node:util";

import { expect, test } from "vitest";

const execute = promisify(execFile);
const script = resolve(import.meta.dirname, "../scripts/verify-package-contents.mjs");

test("keeps package verification scratch inside the registered root and removes it on failure", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "package-contents-test-"));
  const scratchRoot = join(fixture, "registered");
  const standaloneTmp = join(fixture, "standalone");
  const bin = join(fixture, "bin");
  try {
    await Promise.all([scratchRoot, standaloneTmp, bin].map((dir) => mkdir(dir, { mode: 0o700 })));
    await writeFile(join(scratchRoot, "unrelated"), "");
    await writeFile(join(bin, "pnpm"), [
      "#!/bin/sh",
      'for scratch in "$RESERBASE_PACKAGE_VERIFICATION_ROOT"/reserbase-package-verification-*; do',
      '  if test -d "$scratch"; then',
      '    echo "reached registered scratch" >&2',
      "    exit 42",
      "  fi",
      "done",
      'echo "registered scratch missing" >&2',
      "exit 1",
    ].join("\n"), { mode: 0o700 });
    const environment = {
      ...process.env,
      PATH: [bin, process.env.PATH].join(delimiter),
      TMPDIR: standaloneTmp,
      RESERBASE_PACKAGE_VERIFICATION_ROOT: scratchRoot,
    };

    await expect(execute(process.execPath, [script], { env: environment }))
      .rejects.toMatchObject({ stderr: expect.stringContaining("reached registered scratch") });
    await expect(readdir(scratchRoot)).resolves.toEqual(["unrelated"]);
    await expect(readdir(standaloneTmp)).resolves.toEqual([]);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
