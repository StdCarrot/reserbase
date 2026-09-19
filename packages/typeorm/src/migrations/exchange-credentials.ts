import type { QueryRunner } from "typeorm";

import { apiCredentialBaseTableName } from "../entities/api-credential.js";
import {
  applicationPasswordBaseTableName,
} from "../entities/application-password.js";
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

function engine(namespace: DatabaseNamespace) {
  return namespace.dialect === "mysql" ? " ENGINE=InnoDB" : "";
}

export async function upExchangeCredentials(
  queryRunner: QueryRunner,
  namespace: DatabaseNamespace,
) {
  const q = (identifier: string) => quote(namespace, identifier);
  const timestamp = timestampType(namespace);
  const text = textType(namespace);
  const apiCredential = table(namespace, apiCredentialBaseTableName);
  const applicationPassword = table(
    namespace,
    applicationPasswordBaseTableName,
  );
  const principal = table(namespace, principalBaseTableName);
  const organization = table(namespace, organizationBaseTableName);

  await queryRunner.query(
    `CREATE TABLE ${apiCredential} (`
      + `${q("credential_id")} varchar(64) NOT NULL PRIMARY KEY, `
      + `${q("organization_id")} varchar(64) NOT NULL, `
      + `${q("principal_id")} varchar(64) NOT NULL, `
      + `${q("subject_kind")} varchar(24) NOT NULL, `
      + `${q("label")} varchar(128) NOT NULL, `
      + `${q("secret_hash")} varchar(64) NOT NULL, `
      + `${q("scopes")} ${text} NOT NULL, `
      + `${q("created_at")} ${timestamp} NOT NULL, `
      + `${q("expires_at")} ${timestamp} NULL, `
      + `${q("last_used_at")} ${timestamp} NULL, `
      + `${q("revoked_at")} ${timestamp} NULL, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_api_subject_kind"))} `
      + `CHECK (${q("subject_kind")} IN ('USER', 'SERVICE_PRINCIPAL')), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "fk_api_credential_org"))} `
      + `FOREIGN KEY (${q("organization_id")}) REFERENCES ${organization} (`
      + `${q("organization_id")}) ON DELETE CASCADE, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "fk_api_credential_principal"))} `
      + `FOREIGN KEY (${q("principal_id")}) REFERENCES ${principal} (`
      + `${q("principal_id")}) ON DELETE CASCADE, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ux_api_credential_tenant"))} `
      + `UNIQUE (${q("organization_id")}, ${q("credential_id")}))`
      + engine(namespace),
  );
  await queryRunner.query(
    `CREATE INDEX ${q(tenancySchemaObjectName(namespace, "ix_api_credential_owner"))} `
      + `ON ${apiCredential} (`
      + `${q("organization_id")}, ${q("principal_id")}, ${q("revoked_at")})`,
  );

  await queryRunner.query(
    `CREATE TABLE ${applicationPassword} (`
      + `${q("application_password_id")} varchar(64) NOT NULL PRIMARY KEY, `
      + `${q("organization_id")} varchar(64) NOT NULL, `
      + `${q("principal_id")} varchar(64) NOT NULL, `
      + `${q("label")} varchar(128) NOT NULL, `
      + `${q("secret_hash")} varchar(64) NOT NULL, `
      + `${q("scopes")} ${text} NOT NULL, `
      + `${q("created_at")} ${timestamp} NOT NULL, `
      + `${q("expires_at")} ${timestamp} NULL, `
      + `${q("last_used_at")} ${timestamp} NULL, `
      + `${q("revoked_at")} ${timestamp} NULL, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "fk_app_password_org"))} `
      + `FOREIGN KEY (${q("organization_id")}) REFERENCES ${organization} (`
      + `${q("organization_id")}) ON DELETE CASCADE, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "fk_app_password_principal"))} `
      + `FOREIGN KEY (${q("principal_id")}) REFERENCES ${principal} (`
      + `${q("principal_id")}) ON DELETE CASCADE, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ux_app_password_tenant"))} `
      + `UNIQUE (${q("organization_id")}, ${q("application_password_id")}))`
      + engine(namespace),
  );
  await queryRunner.query(
    `CREATE INDEX ${q(tenancySchemaObjectName(namespace, "ix_app_password_owner"))} `
      + `ON ${applicationPassword} (`
      + `${q("organization_id")}, ${q("principal_id")}, ${q("revoked_at")})`,
  );
}

export async function downExchangeCredentials(
  queryRunner: QueryRunner,
  namespace: DatabaseNamespace,
) {
  await queryRunner.query(
    `DROP TABLE ${table(namespace, applicationPasswordBaseTableName)}`,
  );
  await queryRunner.query(
    `DROP TABLE ${table(namespace, apiCredentialBaseTableName)}`,
  );
}
