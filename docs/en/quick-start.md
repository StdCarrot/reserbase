# Quick Start: Run a Booking Host

Run a small Next.js app with SQLite, a seeded fixed occurrence, and a customer persisted by the Reserbase identity adapter. The verifier uses the public SDK over HTTP to check availability, create a booking, and cancel it.

## Prepare the app

Use one of the supported Node.js versions and a matching set of Reserbase packages. The workspace packages use version `0.0.0` and require local package artifacts. Follow the [booking demo setup](./booking-demo/README.md) to copy the app, install the packages, and set the local configuration.

## Apply migrations, seed, and start

From the copied app directory, with the demo environment set, run:

```sh
pnpm exec reserbase migrate --dry-run
pnpm exec reserbase migrate --apply
node scripts/seed.mjs
pnpm build
pnpm exec next start --hostname 127.0.0.1 --port 3000
```

Migration preview inspects the configuration without opening the database. The apply command and seed run before startup. The route opens the runtime connection and serves the three customer booking operations under `/api/booking/v1`.

## Verify the flow

From the same app directory in a separate shell, run:

```sh
node --env-file=.env.local scripts/verify.mjs
```

The verifier signs in the seeded customer, checks that a cookie mutation without CSRF proof fails, and confirms both a booking replay and cancellation replay. It checks the database to confirm the original booking used the occurrence’s capacity once and cancellation restored it. A successful run prints `Booking flow passed: authenticated, booked once, cancelled, capacity restored.`

See the [customer booking API](./booking-host.md) for the SDK contract and the [product guide](./building-a-reservation-product.md) for full server composition. Use the [installation guide](../../INSTALLATION.md) when creating route shims in a separate host with the CLI.
