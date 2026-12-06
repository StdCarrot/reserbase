# Reference database benchmarks

The PostgreSQL reference run passed the release performance thresholds. The MySQL run used the same production build, dataset, and request schedule for comparison.

| Measured result | PostgreSQL 18.7 | MySQL 8.4.13 |
| --- | ---: | ---: |
| Availability p95 | 44.041 ms | 102.624 ms |
| Booking p95 | 134.947 ms | 186.658 ms |
| Largest gap between unrelated read completions during contention | 154.061 ms | 137.904 ms |
| Maximum dispatch lag | 16.817 ms | 4.802 ms |
| Successful availability reads | 5,700 | 5,700 |
| Confirmed bookings | 30 | 30 |
| Expected capacity conflicts | 270 | 270 |
| Rate-limited requests | 0 | 0 |
| Unexpected errors | 0 | 0 |
| Confirmed overbooking | 0 | 0 |

Each run offered 100 requests per second for 16 seconds of warmup and 60 measured seconds. The measured mix was 95% availability reads and 5% booking writes. Every two seconds, ten simultaneous writes targeted one capacity-one meeting-room window or one fixed museum occurrence. Availability reads alternated between separate room and museum offerings throughout the writes. An independent database connection verified one committed booking and one unit of occupied capacity per burst, using room allocations and museum occurrence counters.

The p95 values use the nearest rank of client dispatch-to-response timings. Availability includes successful responses and booking includes expected capacity conflicts. The PostgreSQL limits are 300 ms for availability p95, 1,000 ms for booking p95, and fewer than 1% unexpected errors. The validator also requires zero confirmed overbooking and limits gaps between unrelated read completions during a contention burst to one second. MySQL uses the same workload and checks for valid measurements and safe booking outcomes.

## Recorded conditions

- One production Next.js 16.2.10 process on Node.js 22.13.0, ABI 127, with two virtual CPUs and a 2 GiB memory limit. Each database had one virtual CPU and a 2 GiB memory limit. The runner verified both limits against Linux cgroup v2 and Docker settings.
- An Apple M1 Pro Mac with eight CPUs and 16 GiB of memory ran the client. The shared OrbStack Linux ARM64 VM had four virtual CPUs and approximately 2.91 GiB of memory, so the container limits were ceilings within the shared VM. The engines ran separately. Neither run recorded an OOM event.
- The same UTC fixture began with two organizations, 96 principals, two locations, four offerings, two resources, six schedules, 29 finite occurrences, and no bookings. The application connection pool was configured for ten connections, and ten sessions remained open after each measured run.
- PostgreSQL used a dedicated schema with `fsync` and `synchronous_commit` enabled, 100 maximum connections, and `shared_buffers` reported as 163,848 kB. MySQL used a table-prefix namespace, a 128 MiB InnoDB buffer pool, 100 maximum connections, and `innodb_flush_log_at_trx_commit` and `sync_binlog` set to 1.
- The runs started on December 2, 2026 at 18:26:36 and 18:28:02 UTC. Their shared source base was `973b3e8026f658c45d05504aad29e07a8ccf4fd6` and the measured source digest was `1efb63eee0a8683a0f5460329843a1fe46c2538992009cda52ad2088e3225585`. The machine-readable results include the image identities, runtime settings, raw timings, committed-state observations, and resource cleanup receipts.

[PostgreSQL reference result](benchmarks/results/postgres-reference.json) · [MySQL comparison result](benchmarks/results/mysql-comparison.json)

## Reproduce and validate

Run both engines sequentially on a Docker host with Linux cgroup v2. Choose a new evidence directory under an existing parent directory.

The loopback benchmark fixture sets the shared pre-authentication admission budget to 6,500 requests per 60 seconds to accommodate the 100-request-per-second workload. The authenticated rate limit and booking contention checks still apply. The published measurements predate the shared admission limiter.

```sh
pnpm benchmark:reference /tmp/reserbase-reference-run
node --experimental-strip-types benchmarks/reference/report.ts compare \
  /tmp/reserbase-reference-run/postgres-result.json \
  /tmp/reserbase-reference-run/mysql-result.json
```

The runner builds the application from a source snapshot, seeds each database, measures the workload, and removes its containers, network, and volumes. The comparison recalculates the metrics from raw timings and checks that the source, host, application image, dataset, and pool configuration match.
