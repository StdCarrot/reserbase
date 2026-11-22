# Release Reserbase packages

The repository uses `0.0.0` as a workspace version. Use the same release version across the public Reserbase packages. Published packages must carry their declared export maps, Node.js ranges, external peers, build output, and the [Apache License 2.0](LICENSE), and the [Reserbase notice](NOTICE).

Use major versions for incompatible public changes, minor versions for compatible additions, and patch versions for compatible fixes. Review REST and generated SDK compatibility, exported package entry points, host configuration, peer ranges, and migration and persisted-data compatibility when selecting a version. An upgrade can need a separate migration even when the public API is compatible. Describe deployment order, required host changes, and rollback limits for affected versions.

Evaluate the release from its exact source. Verify the database matrix, current and minimum runtime, representative apps, browser and protocol behavior, and benchmark inputs and results. Review the archives and use a clean downstream installation to exercise the CLI-generated production host.

```sh
pnpm verify:package-contents
evidence_parent="$(mktemp -d "${TMPDIR:-/tmp}/reserbase-release.XXXXXX")"
pnpm verify:release --output "$evidence_parent/evidence"
```

Run these checks from the workspace with its pinned pnpm version and a supported Node.js runtime. The full gate needs Docker with Compose, the configured browser executable, and `agent-browser`. On macOS the runner defaults to Google Chrome in `/Applications`. Set `AGENT_BROWSER_EXECUTABLE_PATH` to the absolute executable path when using a different browser installation. Keep the temporary directory outside the checkout. The parent must exist, and the runner creates the new output directory.

If verification stops after writing its manifest, keep the evidence directory and use `pnpm verify:release --resume --output "$evidence_parent/evidence"` with the original commit, source digest, and current Node.js version. The runner checks receipts from passed steps and writes new work to a separate attempt directory. Start a new output directory after changing the source or runtime, or if the original output has no manifest.

Inspect the resulting package metadata and archive inclusion before authorizing publication. A successful local check leaves the project unpublished. Publication requires the configured package-registry credentials and release authorization.
