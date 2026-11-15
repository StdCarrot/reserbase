import assert from "node:assert/strict";
import { rename, writeFile } from "node:fs/promises";
import { isAbsolute } from "node:path";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmOutboxRepository,
} from "@reserbase/typeorm";
import { DataSource } from "typeorm";

const env = process.env;
const namespaceName = env.RESERBASE_DATABASE_NAMESPACE;
const reportPath = env.RESERBASE_MUSEUM_LEASE_REPORT;
assert(env.RESERBASE_EXAMPLE_ACCEPTANCE === "1" && namespaceName && reportPath && isAbsolute(reportPath));
const dialect = env.RESERBASE_DATABASE_DIALECT;
assert(dialect === "postgres" || dialect === "mysql" || dialect === "sqlite");
const namespace = createDatabaseNamespace({
  dialect,
  ...(dialect === "postgres" ? { schema: namespaceName } : { tablePrefix: namespaceName }),
});
const configuration = createReserbaseDataSourceConfiguration(namespace);
const dataSource = dialect === "sqlite"
  ? new DataSource({ ...configuration, type: "better-sqlite3", database: env.RESERBASE_DATABASE_PATH })
  : new DataSource({ ...configuration, type: dialect, url: env.RESERBASE_DATABASE_URL });

await dataSource.initialize();
const records = await createTypeOrmOutboxRepository(dataSource).claim({
  jobId: "delivery.booking-domain-event",
  batchSize: 1,
  attemptLimit: 8,
  leaseOwner: "museum-interrupted-worker",
  leaseDurationSeconds: 1,
});
assert.equal(records.length, 1);
const [{ eventId, leaseExpiresAt }] = records;
const pending = reportPath + ".tmp";
await writeFile(pending, JSON.stringify({ eventId, leaseExpiresAt, pid: process.pid }), { flag: "wx", mode: 0o600 });
await rename(pending, reportPath);
// The scenario terminates this owned worker before it can acknowledge the lease.
await new Promise(() => { setInterval(() => {}, 30_000); });
