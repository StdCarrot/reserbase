import type { EntityManager } from "typeorm";

export async function readDatabaseTime(manager: EntityManager) {
  const dialect = manager.connection.options.type;
  const query = dialect === "mysql"
    ? "SELECT ROUND(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000) AS value"
    : dialect === "postgres"
      ? `SELECT CURRENT_TIMESTAMP AS "value"`
      : "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS value";
  const rows = await manager.query(query) as Array<{ value: unknown }>;
  const value = rows[0]?.value;
  if (dialect === "mysql" && value !== null && value !== undefined) {
    const milliseconds = Number(value);
    if (Number.isSafeInteger(milliseconds)) return new Date(milliseconds);
  }
  if (dialect !== "mysql") {
    const date = value instanceof Date ? value : new Date(String(value));
    if (!Number.isNaN(date.getTime())) return date;
  }
  throw new TypeError("Database time is invalid.");
}
