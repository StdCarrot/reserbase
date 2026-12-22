# Install Reserbase in a Next.js application

Use Node.js 22.24.0 or later in the 22.x line, or Node.js 24.11.0 or later. The commands below use pnpm 11.29.1. The Next.js adapter has peers Next.js `^16.4.5`, React `^19.2.0`, and React DOM `^19.2.0`. Select matching Reserbase package versions from the same distribution. The repository [Quick Start](docs/en/quick-start.md) uses local archives in a standalone demo.

If a different pnpm version is on your path, open a shell with the pinned version. Run the pnpm commands below in that shell.

```sh
npm exec --yes --package=pnpm@11.29.1 -- sh
```

Use an LTS release within that range for the bundled OAuth and OpenID Connect provider. On a non-LTS runtime within the range, `reserbase compatibility` reports the informational `OIDC_PROVIDER_NON_LTS` warning.

## Download the release

Get all twelve `.tgz` files and `SHA256SUMS` from [Reserbase v0.1.0](https://github.com/reserbase/reserbase/releases/tag/v0.1.0). The following commands use the GitHub CLI and `shasum` to download and verify the files in a fresh directory.

```sh
PACKS_DIR="$(mktemp -d /tmp/reserbase-packs.XXXXXX)"
gh release download v0.1.0 --repo reserbase/reserbase --dir "$PACKS_DIR" \
  --pattern '*.tgz' --pattern SHA256SUMS
(cd "$PACKS_DIR" && shasum -a 256 -c SHA256SUMS)
```

After all twelve checks pass, [configure the host](#configure-the-host) using the files in `$PACKS_DIR`.

## Pack the packages

To build the twelve `0.1.0` archives locally, run these commands from the same checkout.

```sh
pnpm install --frozen-lockfile
PACKS_DIR="$(mktemp -d /tmp/reserbase-packs.XXXXXX)"
pnpm --recursive --filter './packages/**' --workspace-concurrency=1 build
for package in packages/*; do
  pnpm --dir "$package" pack --pack-destination "$PACKS_DIR"
done
```

## Configure the host

Run the installer from the Next.js host root, with its `package.json` and exactly one App Router directory at `app/` or `src/app/`. The installer generates TypeScript files. Install `typescript`, `@types/node`, `@types/react`, and `@types/react-dom` as development dependencies, including in a host otherwise written in JavaScript.

Install `@reserbase/admin`, `@reserbase/cli`, `@reserbase/core`, `@reserbase/next`, `@reserbase/server`, and `@reserbase/typeorm` as direct dependencies of the host. The generated administration route imports `@reserbase/admin` at build time. Install TypeORM `^1.1.4` and the supported driver for the chosen dialect. Use `pg` `^8.22.0` for PostgreSQL, `mysql2` `^3.25.0` for MySQL, or `better-sqlite3` `^13.2.0` for SQLite.

Use `file:` paths for the Reserbase archives in the host's `package.json`, such as `"@reserbase/cli": "file:../packs/reserbase-cli-0.1.0.tgz"`. At the pnpm project root, map the Reserbase package names to the same archives under `overrides` in `pnpm-workspace.yaml`. Include the transitive packages `@reserbase/auth`, `@reserbase/caldav`, `@reserbase/notifications`, and `@reserbase/payments` so their references also resolve to the local distribution. Keep the host's existing dependencies and overrides.

Before installing, configure native builds in `pnpm-workspace.yaml`. Allow `argon2` when using Reserbase password authentication. The SQLite driver ships native prebuilds for Linux, macOS, and Windows on x64 and arm64. On those platforms, set `better-sqlite3: false` to use the shipped addon without running a build script.

```yaml
allowBuilds:
  argon2: true
  better-sqlite3: false
```

Run `pnpm install` from the host root.

The default password adapter uses Argon2 0.44.0. Deployments can retain existing password hashes created with Argon2 0.45.1 or 0.45.2.

Add `"typeorm"` to `serverExternalPackages` in the host's Next.js configuration. Keep existing entries and other Next.js settings. This lets TypeORM resolve the installed database driver at runtime. In a new `next.config.mjs` the setting is:

```js
export default {
  serverExternalPackages: ["typeorm"],
};
```

Run the following from the host root for a local SQLite installation:

```sh
pnpm exec reserbase init --dry-run
pnpm exec reserbase init --apply "$REVIEW"
umask 077
mkdir -p "$HOME/.local/state/reserbase"
chmod 700 "$HOME/.local/state/reserbase"
export RESERBASE_DATABASE_PATH="$HOME/.local/state/reserbase/reservations.sqlite"
pnpm exec reserbase check
pnpm exec reserbase compatibility
```

Set `REVIEW` to the value printed by the preview. It shows the content of new files and the paths and line ranges of composed host files. Review existing host code locally and inspect the resulting changes before committing them. Preview again after changing inputs. Use `pnpm exec reserbase` from the target host so preview and apply use its installed CLI. Apply requires that installation even when `--root` selects the host.

Run installation in an operator-owned checkout. Keep its directory ancestry, route directories, and affected files protected from other writers. The installer checks POSIX ownership and group or other write permissions where available. Use a private local filesystem and keep other processes using the same account from editing the checkout during preview and apply. Apply requires an exclusive installation lock. Compose existing routes and Proxy logic manually where the installer reports a collision.

Keep SQLite databases and backups outside the checkout. Use a separate private state directory and filename per installation. If a local test keeps its files in a checkout, exclude the database file and its `-wal`, `-shm`, and `-journal` sidecars from version control. Use the restrictive umask for the process running migrations, for the host, and for backups.

Export the connection environment variable named in the generated or supplied configuration before running `check`. The check reports package compatibility and missing environment variables. The compatibility check compares the host's Reserbase package versions with the executing CLI version. Use the deployed readiness probe to verify connectivity. The default server adapter resolves anonymous requests. Supply host identity, operation services, and any configured providers before accepting production traffic.

For custom mounts, set them in `reserbase.config.json` before previewing the generated route files. The following config uses the default mount paths and a dedicated PostgreSQL schema.

```json
{
  "version": 1,
  "mounts": {
    "apiPath": "/api/reserbase/v1",
    "administrationPath": "/admin/reserbase",
    "caldavPath": "/reserbase/dav"
  },
  "database": {
    "namespace": { "dialect": "postgres", "schema": "reserbase" },
    "connectionEnv": "RESERBASE_DATABASE_URL"
  },
  "adapters": { "server": "./reserbase.server.js" }
}
```

Put credentials and connection values in the deployment secret store. Use `requiredEnv` to check for additional required variable names. Keep the browser-facing origin and mount paths consistent across the host, proxy, cookie configuration, and API client. The generated Next.js shim uses the adapter defaults. A host with custom session or CSRF names must supply matching `requestContext` settings when composing its Next.js adapter. [Cookie mutation contract](docs/en/booking-host.md#mount-the-routes).

For remote MySQL, use the server DNS name in the connection URL. The generated host verifies the certificate and hostname using the Node.js trust store. If the database uses a private CA, set `database.mysqlTls` to `{ "caEnv": "RESERBASE_MYSQL_CA" }` and inject the PEM certificate chain through that variable. Runtime, migrations, and diagnostics all use this configuration. Enable required TLS on the database account. Local connections to `localhost`, `127.0.0.1`, or `[::1]` can omit `mysqlTls` for development. Use brackets around the IPv6 address in the URL, for example `mysql://booking@[::1]:3306/bookings`. Set `mysqlTls` to `{}` to require verified TLS on a local DNS name.

Review and [apply migrations](MIGRATIONS.md) on the target database before starting traffic. Set `RESERBASE_OPERATIONAL_PROBE_TOKEN` in the deployment secret store for the generated host. Build and start the host with its production Next.js commands, then verify [readiness and migration state](OPERATIONS.md#health-and-migration-checks) with the probe credential. For the customer API, see the [embedded booking host](docs/en/booking-host.md). See the [example catalog](docs/en/examples.md) for reference compositions.

## Upgrade an existing host

For a MySQL host, set `mysql2` to the [supported driver range](#configure-the-host) in the host's `package.json`. Run `pnpm update mysql2` from the host root and verify the resolved driver version in `pnpm-lock.yaml`. Run `pnpm exec reserbase compatibility` to check the installed version. Commit both files before redeploying.

An existing generated shim can keep its host routes and add probe access through the host adapter. In the object returned from `createServerConfig`, add `operationalProbeAccess: createOperationalProbeBearerAccess(process.env.RESERBASE_OPERATIONAL_PROBE_TOKEN)` and import the helper from `@reserbase/server`. The installer preserves an existing managed shim, so upgrading the packages alone does not add this configuration.

Update existing administration pages in place. The installer preserves previously generated pages. Resolve the server session with `prepareNextRequest(request, instance.requestContext)`. Pass the adapter's `csrfCookieName` and `csrfHeaderName` to `AdminApp` and pass the cookie's value as `csrfToken` when present. The browser sign-in flow must rotate the readable CSRF proof when it replaces the session and remove it on sign-out. Users with older sessions can sign in again to obtain the proof. Pass the mounted operation names in `availableOperations` and use the same public origin as the API route. [Reference administration page](apps/reference-next/app/admin/reserbase/[[...path]]/page.tsx).

Review [interactive account and OAuth changes](OPERATIONS.md#interactive-account-and-oauth-upgrades) before upgrading a host that uses the bundled identity flows.

## OpenNext AWS builds

An independent pnpm host using OpenNext AWS 4.2.1 needs the workspace's scoped Terser override at the consuming project root. Merge the entry into the host's existing `pnpm-workspace.yaml` overrides.

```yaml
overrides:
  "@node-minify/terser@10.5.0>terser": 5.51.4
```

The override keeps the OpenNext minifier on the Terser 5 API.
