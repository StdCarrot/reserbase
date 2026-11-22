# Release Reserbase packages

The repository uses `0.0.0` as a workspace version. Use the same release version across the public Reserbase packages. Published packages must carry their declared export maps, Node.js ranges, external peers, build output, and the [Apache License 2.0](LICENSE), and the [Reserbase notice](NOTICE).

Use major versions for incompatible public changes, minor versions for compatible additions, and patch versions for compatible fixes. Review REST and generated SDK compatibility, exported package entry points, host configuration, peer ranges, and migration and persisted-data compatibility when selecting a version. An upgrade can need a separate migration even when the public API is compatible. Describe deployment order, required host changes, and rollback limits for affected versions.

Evaluate the release from its exact source. Verify the database matrix, current and minimum runtime, representative apps, browser and protocol behavior, and benchmark inputs and results. Review the archives and use a clean downstream installation to exercise the CLI-generated production host.

```sh
pnpm verify:package-contents
pnpm verify:release --output /absolute/new-evidence-directory
```

Inspect the resulting package metadata and archive inclusion before authorizing publication. A successful local check leaves the project unpublished. Publication requires the configured package-registry credentials and release authorization.
