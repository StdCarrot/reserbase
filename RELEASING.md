# Release Reserbase packages

Use the same release version across all twelve public Reserbase packages. The `0.1.0` source produces a matching set of local archives for [installation](INSTALLATION.md#pack-the-packages). Each package must contain its declared export map, Node.js range, external peers, build output, the [Apache License 2.0](LICENSE), and the [Reserbase notice](NOTICE).

Use major versions for incompatible public changes, minor versions for compatible additions, and patch versions for compatible fixes. Review REST and generated SDK compatibility, exported package entry points, host configuration, peer ranges, and migration and persisted-data compatibility when selecting a version. An upgrade can need a separate migration even when the public API is compatible. Describe deployment order, required host changes, and rollback limits for affected versions.

Evaluate the release from its exact source. Verify the database matrix, current and minimum runtime, representative apps, browser and protocol behavior, and benchmark inputs and results. The release gate installs the same package archives into clean downstream hosts on the current runtime and Node.js 22.24.0. SDK verification compares the candidate OpenAPI contract against the retained previous public contract. Update that baseline only after reviewing compatibility and versioning evidence.

```sh
pnpm verify:package-contents
evidence_parent="$(mktemp -d "${TMPDIR:-/tmp}/reserbase-release.XXXXXX")"
pnpm verify:release --output "$evidence_parent/evidence"
```

Run these checks from the workspace with its pinned pnpm version and a supported Node.js runtime. The full gate needs Docker with Compose, the configured browser executable, and `agent-browser`. On macOS the runner defaults to Google Chrome in `/Applications`. Set `AGENT_BROWSER_EXECUTABLE_PATH` to the absolute executable path when using a different browser installation. Keep the temporary directory outside the checkout. The parent must exist, and the runner creates the new output directory.

Keep release evidence in a private directory with protected ancestry on an operator-controlled filesystem. For the Lambda step, commit the candidate source files first so the tracked build snapshot matches the release inputs. The runner builds OpenNext from that snapshot with a restricted environment and a fresh lockfile install. It checks the full output for private configuration, SQLite databases, and test fixtures and retains the artifact in the attempt directory. The invocation uses those retained files.

If verification stops after writing its manifest, keep the evidence directory and use `pnpm verify:release --resume --output "$evidence_parent/evidence"` with the original commit, source digest, and current Node.js version. The runner checks receipts and verifies the retained Lambda and npm artifact digests before writing new work to a separate attempt directory. Start a new output directory after changing the source or runtime, or if the original output has no manifest.

The completed receipt records the archive directory relative to the evidence directory. Inspect those archives and verify their SHA-256 digests against the package receipt before authorizing publication of those files. A repack requires its own digest comparison.

For a GitHub release, tag the verified commit, attach the twelve verified archives and a `SHA256SUMS` file, and check the downloads against the receipt. Publishing to a package registry requires registry credentials and separate authorization.

## GitHub Actions

Jobs run only when the repository is public. They use standard Ubuntu 24.04 runners with read-only repository access.

- [CI](.github/workflows/ci.yml) builds the workspace and runs type checks, unit tests, and package boundary checks on pushes to `main` and pull requests targeting `main`. Pushes to `main` also run integration tests on PostgreSQL, MySQL, and SQLite.
- [Dependency audits](.github/workflows/security.yml) check production dependencies and the full workspace weekly, on demand, and when dependency inputs change in a push or pull request to `main`.
- [Release verification](.github/workflows/release.yml) runs the full release gate on demand and when a tag matching `v*` is pushed.
- The standalone [reference benchmark](.github/workflows/benchmark.yml) runs on demand.

These workflows do not publish packages. Release verification removes temporary evidence and archives when the job ends. Before authorizing publication, run the release gate independently and retain its evidence as described above.
