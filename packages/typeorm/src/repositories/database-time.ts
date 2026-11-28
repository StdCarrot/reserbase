import type { EntityManager } from "typeorm";

export async function readDatabaseTime(
  manager: EntityManager,
  options: Readonly<{ wallClock?: boolean }> = {},
): Promise<Date> {
  if (manager.connection.options.type === "mysql") {
    const rows = await manager.query(
      "SELECT ROUND(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000) AS current_time_ms",
    ) as Array<{ current_time_ms: unknown }>;
    const milliseconds = Number(rows[0]?.current_time_ms);
    if (!Number.isSafeInteger(milliseconds)) {
      throw new TypeError("Database time is invalid.");
    }
    return new Date(milliseconds);
  }

  const query = manager.connection.options.type === "postgres"
    ? options.wallClock === true
      ? 'SELECT clock_timestamp() AS "current_time"'
      : 'SELECT CURRENT_TIMESTAMP AS "current_time"'
    : "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS current_time";
  const rows = await manager.query(query) as Array<{ current_time: unknown }>;
  const value = rows[0]?.current_time;
  const timestamp = value instanceof Date ? new Date(value) : new Date(String(value));
  if (Number.isNaN(timestamp.getTime())) {
    throw new TypeError("Database time is invalid.");
  }
  return timestamp;
}
