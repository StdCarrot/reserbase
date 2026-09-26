import type { QueryRunner } from "typeorm";

import {
  calendarObjectBaseTableName,
} from "../entities/calendar-object.js";
import {
  calendarSyncChangeBaseTableName,
} from "../entities/calendar-sync-change.js";
import { organizationBaseTableName } from "../entities/organization.js";
import { principalBaseTableName } from "../entities/principal.js";
import { tenancySchemaObjectName } from "../entities/tenancy-schema.js";
import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";

function quote(namespace: DatabaseNamespace, identifier: string) {
  return namespace.dialect === "mysql"
    ? `\`${identifier}\``
    : `"${identifier}"`;
}

function table(namespace: DatabaseNamespace, baseName: string) {
  const physical = quote(
    namespace,
    namespaceTableName(namespace, baseName),
  );
  if (namespace.strategy === "schema") {
    return `${quote(namespace, namespace.schema)}.${physical}`;
  }
  if (namespace.strategy === "database") {
    return `${quote(namespace, namespace.database)}.${physical}`;
  }
  return physical;
}

function timestampType(namespace: DatabaseNamespace) {
  return namespace.dialect === "postgres"
    ? "timestamptz"
    : namespace.dialect === "mysql"
      ? "datetime(3)"
      : "datetime";
}

function textType(namespace: DatabaseNamespace) {
  return namespace.dialect === "mysql" ? "longtext" : "text";
}

function booleanType(namespace: DatabaseNamespace) {
  return namespace.dialect === "postgres"
    ? "boolean"
    : namespace.dialect === "mysql"
      ? "tinyint(1)"
      : "boolean";
}

function booleanLiteral(namespace: DatabaseNamespace, value: boolean) {
  return namespace.dialect === "postgres"
    ? String(value)
    : value ? "1" : "0";
}

function engine(namespace: DatabaseNamespace) {
  return namespace.dialect === "mysql" ? " ENGINE=InnoDB" : "";
}

export async function upCalendarProjection(
  queryRunner: QueryRunner,
  namespace: DatabaseNamespace,
) {
  const q = (identifier: string) => quote(namespace, identifier);
  const object = table(namespace, calendarObjectBaseTableName);
  const change = table(namespace, calendarSyncChangeBaseTableName);
  const organization = table(namespace, organizationBaseTableName);
  const principal = table(namespace, principalBaseTableName);
  const timestamp = timestampType(namespace);
  const text = textType(namespace);
  const decimal = "decimal(46,30)";

  await queryRunner.query(
    `CREATE TABLE ${object} (`
      + `${q("organization_id")} varchar(64) NOT NULL, `
      + `${q("principal_id")} varchar(64) NOT NULL, `
      + `${q("href")} varchar(512) NOT NULL, `
      + `${q("booking_id")} varchar(64) NOT NULL, `
      + `${q("uid")} varchar(255) NOT NULL, `
      + `${q("sequence")} ${decimal} NOT NULL, `
      + `${q("etag")} varchar(64) NOT NULL, `
      + `${q("content")} ${text} NOT NULL, `
      + `${q("updated_at")} ${timestamp} NOT NULL, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "pk_calendar_object"))} `
      + `PRIMARY KEY (${q("organization_id")}, ${q("principal_id")}, ${q("href")}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "uq_calendar_object_uid"))} `
      + `UNIQUE (${q("organization_id")}, ${q("principal_id")}, ${q("uid")}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "uq_calendar_object_booking"))} `
      + `UNIQUE (${q("organization_id")}, ${q("principal_id")}, ${q("booking_id")}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_calendar_object_sequence"))} `
      + `CHECK (${q("sequence")} >= 0 AND ${q("sequence")} <= 9007199254740991), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "fk_calendar_object_org"))} `
      + `FOREIGN KEY (${q("organization_id")}) REFERENCES ${organization} (`
      + `${q("organization_id")}) ON DELETE CASCADE, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "fk_calendar_object_principal"))} `
      + `FOREIGN KEY (${q("principal_id")}) REFERENCES ${principal} (`
      + `${q("principal_id")}) ON DELETE CASCADE)`
      + engine(namespace),
  );

  await queryRunner.query(
    `CREATE TABLE ${change} (`
      + `${q("organization_id")} varchar(64) NOT NULL, `
      + `${q("principal_id")} varchar(64) NOT NULL, `
      + `${q("sequence")} ${decimal} NOT NULL, `
      + `${q("href")} varchar(512) NOT NULL, `
      + `${q("etag")} varchar(64) NULL, `
      + `${q("deleted")} ${booleanType(namespace)} NOT NULL, `
      + `${q("changed_at")} ${timestamp} NOT NULL, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "pk_calendar_change"))} `
      + `PRIMARY KEY (${q("organization_id")}, ${q("principal_id")}, ${q("sequence")}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_calendar_change_sequence"))} `
      + `CHECK (${q("sequence")} BETWEEN 1 AND 9007199254740991), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_calendar_change_state"))} `
      + `CHECK ((${q("deleted")} = ${booleanLiteral(namespace, false)} `
      + `AND ${q("etag")} IS NOT NULL) OR (`
      + `${q("deleted")} = ${booleanLiteral(namespace, true)} `
      + `AND ${q("etag")} IS NULL)), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "fk_calendar_change_org"))} `
      + `FOREIGN KEY (${q("organization_id")}) REFERENCES ${organization} (`
      + `${q("organization_id")}) ON DELETE CASCADE, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "fk_calendar_change_principal"))} `
      + `FOREIGN KEY (${q("principal_id")}) REFERENCES ${principal} (`
      + `${q("principal_id")}) ON DELETE CASCADE)`
      + engine(namespace),
  );
  await queryRunner.query(
    `CREATE INDEX ${q(tenancySchemaObjectName(namespace, "ix_calendar_change_href"))} `
      + `ON ${change} (${q("organization_id")}, ${q("principal_id")}, `
      + `${q("href")}, ${q("sequence")})`,
  );
}

export async function downCalendarProjection(
  queryRunner: QueryRunner,
  namespace: DatabaseNamespace,
) {
  await queryRunner.query(
    `DROP TABLE ${table(namespace, calendarSyncChangeBaseTableName)}`,
  );
  await queryRunner.query(
    `DROP TABLE ${table(namespace, calendarObjectBaseTableName)}`,
  );
}
