# Quick Start: Run a Booking Host

Run a small Next.js app with SQLite, a seeded fixed occurrence, and a customer persisted by the Reserbase identity adapter. The host serves three customer booking operations under `/api/booking/v1`. The verifier signs in over HTTP and uses the public SDK to check availability, create and cancel a booking, and verify that retries preserve the result and capacity.

Follow the [booking demo walkthrough](./booking-demo/README.md) to install the local package archives, apply migrations, seed the database, and run the proof.

See the [customer booking API](./booking-host.md) for the SDK contract and the [product guide](./building-a-reservation-product.md) for full server composition. Use the [installation guide](../../INSTALLATION.md) when creating route shims in a separate host with the CLI.
