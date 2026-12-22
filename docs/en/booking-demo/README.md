# Run a local booking host

This example mounts the three-operation [customer booking API](../booking-host.md) in a standalone Next.js host. It uses a local SQLite file and a seeded customer. Run it on loopback for development.

Use a supported Node.js version and pnpm 11.29.1. From the repository root, [download and verify the release](../../../INSTALLATION.md#download-the-release) or build the archives locally with the commands below. Both paths set `PACKS_DIR`.

```sh
pnpm install --frozen-lockfile
pnpm --recursive --filter './packages/**' --workspace-concurrency=1 build
PACKS_DIR="$(mktemp -d /tmp/reserbase-booking-packs.XXXXXX)"
for package in packages/*; do
  pnpm --dir "$package" pack --pack-destination "$PACKS_DIR" || exit 1
done
```

Copy the demo into a fresh directory outside the checkout. Use the archives for direct and transitive Reserbase dependencies.

```sh
export RESERBASE_VERSION=0.1.0
DEMO_DIR="$(mktemp -d /tmp/reserbase-booking-demo.XXXXXX)"
cp -R docs/en/booking-demo/. "$DEMO_DIR/"
cd "$DEMO_DIR"
node scripts/use-local-packs.mjs "$PACKS_DIR"
pnpm install
```

Create local credentials and set the SQLite file and loopback origin. Use a writable directory and an available port. If you change the port, update the origin and the startup command together. Keep this environment file out of version control.

```sh
umask 077
{
  printf '%s\n' 'RESERBASE_DATABASE_PATH=./demo.sqlite'
  printf '%s\n' 'RESERBASE_DEMO_ORIGIN=http://127.0.0.1:3000'
  printf 'RESERBASE_DEMO_KEY=%s\n' "$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))')"
  printf 'RESERBASE_DEMO_PASSWORD=%s\n' "$(node -e 'process.stdout.write(require("node:crypto").randomBytes(24).toString("base64url"))')"
} > .env.local
set -a
. ./.env.local
set +a

pnpm exec reserbase migrate --dry-run
pnpm exec reserbase migrate --apply
node scripts/seed.mjs
pnpm build
pnpm exec next start --hostname 127.0.0.1 --port 3000
```

Migration preview reads the configuration offline. Apply and seed run before startup against the same SQLite file. The seed creates a customer, a tour and one seat for a date relative to the database clock. Seed once per fresh file. When Next.js reports ready, open a second terminal in the demo directory and run the proof.

```sh
node --env-file=.env.local scripts/verify.mjs
```

The script calls the loopback sign-in route with the customer's password. It checks that a wrong password and a foreign origin are rejected and uses the short-lived session and CSRF cookies returned by the host. It also checks that anonymous access and a mutation missing its CSRF token are denied. The SDK then reads availability, books the seat, and cancels the booking. It retries both mutations with their original keys and checks the booking row and capacity counter before and after cancellation. The session expires after five minutes. A successful run prints `Booking flow passed: authenticated, booked once, cancelled, capacity restored.`

Stop Next.js with Ctrl+C. Remove the demo's `.env.local` and `demo.sqlite` files when finished. Delete any accompanying `demo.sqlite-wal` and `demo.sqlite-shm` files after the server stops.
