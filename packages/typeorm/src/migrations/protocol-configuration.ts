import type { QueryRunner } from "typeorm";

import { externalIdentityBaseTableName } from "../entities/external-identity.js";
import { externalIdentityTransactionBaseTableName } from "../entities/external-identity-transaction.js";
import { oauthClientBaseTableName } from "../entities/oauth-client.js";
import { oauthSigningKeyBaseTableName } from "../entities/oauth-signing-key.js";
import { principalBaseTableName } from "../entities/principal.js";
import { protocolProtectionGuardBaseTableName } from "../entities/protocol-protection-guard.js";
import { protocolRecordBaseTableName } from "../entities/protocol-record.js";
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
  const tableName = quote(namespace, namespaceTableName(namespace, baseName));
  if (namespace.strategy === "schema") {
    return `${quote(namespace, namespace.schema)}.${tableName}`;
  }
  if (namespace.strategy === "database") {
    return `${quote(namespace, namespace.database)}.${tableName}`;
  }
  return tableName;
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

export async function upProtocolConfiguration(
  queryRunner: QueryRunner,
  namespace: DatabaseNamespace,
  includeProtocolRecords: boolean,
) {
  const q = (identifier: string) => quote(namespace, identifier);
  const timestamp = timestampType(namespace);
  const text = textType(namespace);
  const protocolGuard = table(
    namespace,
    protocolProtectionGuardBaseTableName,
  );
  const protocolRecord = table(namespace, protocolRecordBaseTableName);
  const oauthClient = table(namespace, oauthClientBaseTableName);
  const signingKey = table(namespace, oauthSigningKeyBaseTableName);
  const externalIdentity = table(namespace, externalIdentityBaseTableName);
  const externalTransaction = table(
    namespace,
    externalIdentityTransactionBaseTableName,
  );
  const principal = table(namespace, principalBaseTableName);

  if (includeProtocolRecords) {
    await queryRunner.query(
      `CREATE TABLE ${protocolGuard} (`
        + `${q("guard_key")} varchar(64) NOT NULL PRIMARY KEY, `
        + `${q("protection_key_id")} varchar(43) NOT NULL, `
        + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_protocol_guard"))} `
        + `CHECK (${q("guard_key")} = 'protocol-record-v1'))${engine(namespace)}`,
    );
    await queryRunner.query(
      `CREATE TABLE ${protocolRecord} (`
        + `${q("model")} varchar(64) NOT NULL, `
        + `${q("identifier_key")} varchar(43) NOT NULL, `
        + `${q("record_envelope")} ${text} NOT NULL, `
        + `${q("protection_key_id")} varchar(43) NOT NULL, `
        + `${q("payload")} ${text} NOT NULL, `
        + `${q("grant_id")} varchar(255) NULL, `
        + `${q("user_code_key")} varchar(43) NULL, `
        + `${q("uid_key")} varchar(43) NULL, `
        + `${q("expires_at")} ${timestamp} NULL, `
        + `${q("consumed_at")} ${timestamp} NULL, `
        + `PRIMARY KEY (${q("model")}, ${q("identifier_key")}))${engine(namespace)}`,
    );
    await queryRunner.query(
      `CREATE INDEX ${q(tenancySchemaObjectName(namespace, "ix_protocol_grant"))} `
        + `ON ${protocolRecord} (${q("grant_id")})`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX ${q(tenancySchemaObjectName(namespace, "ux_protocol_user"))} `
        + `ON ${protocolRecord} (${q("model")}, ${q("user_code_key")})`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX ${q(tenancySchemaObjectName(namespace, "ux_protocol_uid"))} `
        + `ON ${protocolRecord} (${q("model")}, ${q("uid_key")})`,
    );
    await queryRunner.query(
      `CREATE INDEX ${q(tenancySchemaObjectName(namespace, "ix_protocol_expiry"))} `
        + `ON ${protocolRecord} (${q("expires_at")})`,
    );
  }

  await queryRunner.query(
    `CREATE TABLE ${oauthClient} (`
      + `${q("client_id")} varchar(64) NOT NULL PRIMARY KEY, `
      + `${q("client_type")} varchar(16) NOT NULL, `
      + `${q("redirect_uris")} ${text} NOT NULL, `
      + `${q("grant_types")} ${text} NOT NULL, `
      + `${q("scopes")} ${text} NOT NULL, `
      + `${q("client_secret_hash")} ${text} NULL, `
      + `${q("protected_client_secret")} ${text} NULL, `
      + `${q("protection_key_id")} varchar(64) NULL, `
      + `${q("created_at")} ${timestamp} NOT NULL, `
      + `${q("updated_at")} ${timestamp} NOT NULL, `
      + `${q("revoked_at")} ${timestamp} NULL, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_oauth_client_type"))} `
      + `CHECK (${q("client_type")} IN ('PUBLIC', 'CONFIDENTIAL')))${engine(namespace)}`,
  );
  await queryRunner.query(
    `CREATE TABLE ${signingKey} (`
      + `${q("key_id")} varchar(64) NOT NULL PRIMARY KEY, `
      + `${q("public_jwk")} ${text} NOT NULL, `
      + `${q("protected_private_jwk")} ${text} NOT NULL, `
      + `${q("protection_key_id")} varchar(64) NOT NULL, `
      + `${q("created_at")} ${timestamp} NOT NULL, `
      + `${q("activated_at")} ${timestamp} NOT NULL, `
      + `${q("retire_after")} ${timestamp} NULL, `
      + `${q("revoked_at")} ${timestamp} NULL)${engine(namespace)}`,
  );
  await queryRunner.query(
    `CREATE INDEX ${q(tenancySchemaObjectName(namespace, "ix_signing_key_active"))} `
      + `ON ${signingKey} (`
      + `${q("revoked_at")}, ${q("retire_after")}, ${q("activated_at")})`,
  );
  await queryRunner.query(
    `CREATE TABLE ${externalIdentity} (`
      + `${q("external_identity_id")} varchar(64) NOT NULL PRIMARY KEY, `
      + `${q("issuer")} varchar(255) NOT NULL, `
      + `${q("subject_key")} varchar(64) NOT NULL, `
      + `${q("principal_id")} varchar(64) NOT NULL, `
      + `${q("created_at")} ${timestamp} NOT NULL, `
      + `${q("revoked_at")} ${timestamp} NULL, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "fk_external_principal"))} `
      + `FOREIGN KEY (${q("principal_id")}) REFERENCES ${principal} (`
      + `${q("principal_id")}) ON DELETE CASCADE, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ux_external_subject"))} `
      + `UNIQUE (${q("issuer")}, ${q("subject_key")}))${engine(namespace)}`,
  );
  await queryRunner.query(
    `CREATE TABLE ${externalTransaction} (`
      + `${q("transaction_id")} varchar(64) NOT NULL PRIMARY KEY, `
      + `${q("state_key")} varchar(64) NOT NULL, `
      + `${q("nonce_key")} varchar(64) NOT NULL, `
      + `${q("provider_id")} varchar(64) NOT NULL, `
      + `${q("redirect_uri")} varchar(2048) NOT NULL, `
      + `${q("created_at")} ${timestamp} NOT NULL, `
      + `${q("expires_at")} ${timestamp} NOT NULL, `
      + `${q("consumed_at")} ${timestamp} NULL, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ux_external_tx_state"))} `
      + `UNIQUE (${q("state_key")}))${engine(namespace)}`,
  );
  await queryRunner.query(
    `CREATE INDEX ${q(tenancySchemaObjectName(namespace, "ix_external_tx_expiry"))} `
      + `ON ${externalTransaction} (${q("expires_at")}, ${q("state_key")})`,
  );
}

export async function downProtocolConfiguration(
  queryRunner: QueryRunner,
  namespace: DatabaseNamespace,
  includeProtocolRecords: boolean,
) {
  await queryRunner.query(
    `DROP TABLE ${table(namespace, externalIdentityTransactionBaseTableName)}`,
  );
  await queryRunner.query(
    `DROP TABLE ${table(namespace, externalIdentityBaseTableName)}`,
  );
  await queryRunner.query(
    `DROP TABLE ${table(namespace, oauthSigningKeyBaseTableName)}`,
  );
  await queryRunner.query(
    `DROP TABLE ${table(namespace, oauthClientBaseTableName)}`,
  );
  if (includeProtocolRecords) {
    await queryRunner.query(
      `DROP TABLE ${table(namespace, protocolRecordBaseTableName)}`,
    );
    await queryRunner.query(
      `DROP TABLE ${table(namespace, protocolProtectionGuardBaseTableName)}`,
    );
  }
}
