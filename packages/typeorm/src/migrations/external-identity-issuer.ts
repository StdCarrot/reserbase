import type { QueryRunner } from "typeorm";

import {
  externalIdentityBaseTableName,
} from "../entities/external-identity.js";
import { principalBaseTableName } from "../entities/principal.js";
import { tenancySchemaObjectName } from "../entities/tenancy-schema.js";
import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";

function quote(namespace: DatabaseNamespace, identifier: string) {
  const delimiter = namespace.dialect === "mysql" ? "`" : "\"";
  return delimiter
    + identifier.replaceAll(delimiter, delimiter + delimiter)
    + delimiter;
}

function table(
  namespace: DatabaseNamespace,
  baseName: string,
) {
  const tableName = quote(
    namespace,
    namespaceTableName(namespace, baseName),
  );
  if (namespace.strategy === "schema") {
    return `${quote(namespace, namespace.schema)}.${tableName}`;
  }
  if (namespace.strategy === "database") {
    return `${quote(namespace, namespace.database)}.${tableName}`;
  }
  return tableName;
}

async function rebuildSqliteExternalIdentity(
  queryRunner: QueryRunner,
  namespace: Extract<DatabaseNamespace, { dialect: "sqlite" }>,
  issuerLength: 255 | 2_048,
  uniqueColumns: "\"subject_key\"" | "\"issuer\", \"subject_key\"",
) {
  const tableName = namespaceTableName(
    namespace,
    externalIdentityBaseTableName,
  );
  const backupName = `${tableName}__issuer_migration_backup`;
  const existingBackup = await queryRunner.getTable(backupName);
  if (existingBackup !== undefined) {
    throw new Error(
      "External-identity issuer migration backup table already exists.",
    );
  }
  const current = quote(namespace, tableName);
  const backup = quote(namespace, backupName);
  const principal = table(namespace, principalBaseTableName);
  const uniqueName = quote(
    namespace,
    tenancySchemaObjectName(namespace, "ux_external_subject"),
  );
  const foreignKeyName = quote(
    namespace,
    tenancySchemaObjectName(namespace, "fk_external_principal"),
  );

  await queryRunner.query("PRAGMA defer_foreign_keys = ON");
  try {
    await queryRunner.query(
      `ALTER TABLE ${current} RENAME TO ${backup}`,
    );
    await queryRunner.query(
      `CREATE TABLE ${current} (`
        + `"external_identity_id" varchar(64) NOT NULL PRIMARY KEY, `
        + `"issuer" varchar(${issuerLength}) NOT NULL, `
        + `"subject_key" varchar(64) NOT NULL, `
        + `"principal_id" varchar(64) NOT NULL, `
        + `"created_at" datetime NOT NULL, `
        + `"revoked_at" datetime NULL, `
        + `CONSTRAINT ${foreignKeyName} FOREIGN KEY ("principal_id") `
        + `REFERENCES ${principal} ("principal_id") ON DELETE CASCADE, `
        + `CONSTRAINT ${uniqueName} UNIQUE (${uniqueColumns}))`,
    );
    await queryRunner.query(
      `INSERT INTO ${current} (`
        + `"external_identity_id", "issuer", "subject_key", `
        + `"principal_id", "created_at", "revoked_at") `
        + `SELECT "external_identity_id", "issuer", "subject_key", `
        + `"principal_id", "created_at", "revoked_at" FROM ${backup}`,
    );
    await queryRunner.query(`DROP TABLE ${backup}`);
    const violations = await queryRunner.query(
      "PRAGMA foreign_key_check",
    ) as unknown[];
    if (violations.length > 0) {
      throw new Error(
        "External-identity issuer migration violates a foreign key.",
      );
    }
  } finally {
    await queryRunner.query("PRAGMA defer_foreign_keys = OFF");
  }
}

export async function upExternalIdentityIssuer(
  queryRunner: QueryRunner,
  namespace: DatabaseNamespace,
) {
  if (namespace.dialect === "sqlite") {
    await rebuildSqliteExternalIdentity(
      queryRunner,
      namespace,
      2_048,
      "\"subject_key\"",
    );
    return;
  }
  const externalIdentity = table(namespace, externalIdentityBaseTableName);
  const uniqueName = quote(
    namespace,
    tenancySchemaObjectName(namespace, "ux_external_subject"),
  );
  if (namespace.dialect === "postgres") {
    await queryRunner.query(
      `ALTER TABLE ${externalIdentity} DROP CONSTRAINT ${uniqueName}`,
    );
    await queryRunner.query(
      `ALTER TABLE ${externalIdentity} ALTER COLUMN `
        + `${quote(namespace, "issuer")} TYPE varchar(2048)`,
    );
    await queryRunner.query(
      `ALTER TABLE ${externalIdentity} ADD CONSTRAINT ${uniqueName} `
        + `UNIQUE (${quote(namespace, "subject_key")})`,
    );
    return;
  }
  await queryRunner.query(
    `ALTER TABLE ${externalIdentity} `
      + `DROP INDEX ${uniqueName}, `
      + `MODIFY COLUMN ${quote(namespace, "issuer")} varchar(2048) NOT NULL, `
      + `ADD CONSTRAINT ${uniqueName} UNIQUE (`
      + `${quote(namespace, "subject_key")})`,
  );
}

export async function downExternalIdentityIssuer(
  queryRunner: QueryRunner,
  namespace: DatabaseNamespace,
) {
  const externalIdentity = table(namespace, externalIdentityBaseTableName);
  const lengthFunction = namespace.dialect === "sqlite"
    ? "length"
    : "char_length";
  const incompatible = await queryRunner.query(
    `SELECT 1 AS ${quote(namespace, "value")} FROM ${externalIdentity} `
      + `WHERE ${lengthFunction}(${quote(namespace, "issuer")}) > 255 LIMIT 1`,
  ) as unknown[];
  if (incompatible.length > 0) {
    throw new Error(
      "Cannot reverse external-identity issuer migration while issuers exceed 255 characters.",
    );
  }

  if (namespace.dialect === "sqlite") {
    await rebuildSqliteExternalIdentity(
      queryRunner,
      namespace,
      255,
      "\"issuer\", \"subject_key\"",
    );
    return;
  }
  const uniqueName = quote(
    namespace,
    tenancySchemaObjectName(namespace, "ux_external_subject"),
  );
  if (namespace.dialect === "postgres") {
    await queryRunner.query(
      `ALTER TABLE ${externalIdentity} DROP CONSTRAINT ${uniqueName}`,
    );
    await queryRunner.query(
      `ALTER TABLE ${externalIdentity} ALTER COLUMN `
        + `${quote(namespace, "issuer")} TYPE varchar(255)`,
    );
    await queryRunner.query(
      `ALTER TABLE ${externalIdentity} ADD CONSTRAINT ${uniqueName} `
        + `UNIQUE (${quote(namespace, "issuer")}, `
        + `${quote(namespace, "subject_key")})`,
    );
    return;
  }
  await queryRunner.query(
    `ALTER TABLE ${externalIdentity} `
      + `DROP INDEX ${uniqueName}, `
      + `MODIFY COLUMN ${quote(namespace, "issuer")} varchar(255) NOT NULL, `
      + `ADD CONSTRAINT ${uniqueName} UNIQUE (`
      + `${quote(namespace, "issuer")}, ${quote(namespace, "subject_key")})`,
  );
}
