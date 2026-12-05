import type { DataSource } from "typeorm";

export function exactIdentityComparison(dataSource: DataSource, left: string, right: string): string {
  const equality = `${left} = ${right}`;
  if (dataSource.options.type !== "mysql") return equality;
  return `(${equality} AND CAST(CONVERT(${left} USING utf8mb4) AS BINARY)`
    + ` = CAST(CONVERT(${right} USING utf8mb4) AS BINARY))`;
}
