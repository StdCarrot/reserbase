import type { ValueTransformer } from "typeorm";

import { databaseNamespaceFingerprint } from "../namespace-fingerprint.js";
import type { DatabaseNamespace } from "../namespace.js";

export const safeIntegerDecimalPrecision = 46;
export const safeIntegerDecimalScale = 30;
export const maximumSafeIntegerSql = "9007199254740991";
export const mysqlCaseSensitiveCollation = "utf8mb4_0900_as_cs";

export function tenancySchemaObjectName(
  namespace: DatabaseNamespace,
  token: string,
) {
  return `rb_${databaseNamespaceFingerprint(namespace).slice(0, 12)}_${token}`;
}

export function timestampColumnOptions(namespace: DatabaseNamespace) {
  return namespace.dialect === "postgres"
    ? { type: "timestamptz" as const }
    : namespace.dialect === "mysql"
      ? { type: "datetime" as const, precision: 3 }
      : { type: "datetime" as const };
}

export function quotedColumn(
  namespace: DatabaseNamespace,
  columnName: string,
) {
  return namespace.dialect === "mysql"
    ? `\`${columnName}\``
    : `"${columnName}"`;
}

export function enumCheckExpression(
  namespace: DatabaseNamespace,
  columnName: string,
  values: readonly string[],
) {
  return `${quotedColumn(namespace, columnName)} IN (`
    + values.map((value) => `'${value}'`).join(", ")
    + `)`;
}

export function literalCheckExpression(
  namespace: DatabaseNamespace,
  columnName: string,
  value: string,
) {
  return `${quotedColumn(namespace, columnName)} = '${value}'`;
}

export function nullableDifferentColumnCheckExpression(
  namespace: DatabaseNamespace,
  nullableColumnName: string,
  comparedColumnName: string,
) {
  const nullableColumn = quotedColumn(namespace, nullableColumnName);
  return `${nullableColumn} IS NULL OR ${nullableColumn} <> `
    + quotedColumn(namespace, comparedColumnName);
}

export function nonnegativeCheckExpression(
  namespace: DatabaseNamespace,
  columnName: string,
) {
  return `${quotedColumn(namespace, columnName)} >= 0`;
}

export function policyValueCheckExpression(namespace: DatabaseNamespace) {
  const state = quotedColumn(namespace, "state");
  const value = quotedColumn(namespace, "value");
  return `(${state} = 'VALUE' AND ${value} IS NOT NULL) OR (`
    + `${state} IN ('INHERIT', 'DISABLED', 'UNLIMITED') `
    + `AND ${value} IS NULL)`;
}

export function resourceCapacityCheckExpression(namespace: DatabaseNamespace) {
  const capacityState = quotedColumn(namespace, "capacity_state");
  const capacityValue = quotedColumn(namespace, "capacity_value");
  const integralValue = namespace.dialect === "postgres"
    ? `${capacityValue} = trunc(${capacityValue})`
    : namespace.dialect === "mysql"
      ? `${capacityValue} = FLOOR(${capacityValue})`
      : `typeof(${capacityValue}) = 'integer'`;

  return `((${capacityState} = 'VALUE' `
    + `AND ${capacityValue} IS NOT NULL `
    + `AND ${integralValue} `
    + `AND ${capacityValue} BETWEEN 1 AND ${maximumSafeIntegerSql}) `
    + `OR (${capacityState} = 'UNLIMITED' AND ${capacityValue} IS NULL))`;
}

export function catalogOwnershipCheckExpression(namespace: DatabaseNamespace) {
  const ownerKind = quotedColumn(namespace, "owner_kind");
  const ownerPrincipalId = quotedColumn(namespace, "owner_principal_id");
  return `((${ownerKind} = 'ORGANIZATION' AND ${ownerPrincipalId} IS NULL) `
    + `OR (${ownerKind} = 'PRINCIPAL' AND ${ownerPrincipalId} IS NOT NULL))`;
}

function parseSafeIntegerDecimal(value: unknown, minimum: 0 | 1) {
  if (
    typeof value === "number"
    && Number.isSafeInteger(value)
    && value >= minimum
  ) {
    return value;
  }
  if (
    typeof value === "string"
    && /^[0-9]+(?:\.0+)?$/.test(value)
  ) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed) && parsed >= minimum) {
      return parsed;
    }
  }
  throw new TypeError(
    minimum === 0
      ? "Value must be a nonnegative safe integer"
      : "Finite resource capacity must be a positive safe integer",
  );
}

export const safeIntegerDecimalTransformer: ValueTransformer = Object.freeze({
  to(value: number | null) {
    return value === null ? null : parseSafeIntegerDecimal(value, 1).toString();
  },
  from(value: unknown) {
    return value === null ? null : parseSafeIntegerDecimal(value, 1);
  },
});

export const nonnegativeSafeIntegerDecimalTransformer: ValueTransformer = Object.freeze({
  to(value: number | null) {
    return value === null ? null : parseSafeIntegerDecimal(value, 0).toString();
  },
  from(value: unknown) {
    return value === null ? null : parseSafeIntegerDecimal(value, 0);
  },
});
