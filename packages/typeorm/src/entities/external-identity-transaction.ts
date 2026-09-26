import { EntitySchema } from "typeorm";

import { namespaceTableName, type DatabaseNamespace } from "../namespace.js";
import {
  tenancySchemaObjectName,
  timestampColumnOptions,
} from "./tenancy-schema.js";

export type ExternalIdentityTransactionRecord = Readonly<{
  transactionId: string;
  stateKey: string;
  nonceKey: string;
  providerId: string;
  redirectUri: string;
  createdAt: Date;
  expiresAt: Date;
  consumedAt: Date | null;
}>;

export const externalIdentityTransactionEntityName =
  "ReserbaseExternalIdentityTransaction";
export const externalIdentityTransactionBaseTableName =
  "external_identity_transaction";

export function createExternalIdentityTransactionEntity(
  namespace: DatabaseNamespace,
) {
  return new EntitySchema<ExternalIdentityTransactionRecord>({
    name: externalIdentityTransactionEntityName,
    tableName: namespaceTableName(
      namespace,
      externalIdentityTransactionBaseTableName,
    ),
    ...(namespace.strategy === "schema" ? { schema: namespace.schema } : {}),
    ...(namespace.strategy === "database"
      ? { database: namespace.database }
      : {}),
    columns: {
      transactionId: {
        name: "transaction_id",
        type: String,
        length: 64,
        primary: true,
      },
      stateKey: {
        name: "state_key",
        type: String,
        length: 64,
      },
      nonceKey: {
        name: "nonce_key",
        type: String,
        length: 64,
      },
      providerId: {
        name: "provider_id",
        type: String,
        length: 64,
      },
      redirectUri: {
        name: "redirect_uri",
        type: String,
        length: 2_048,
      },
      createdAt: {
        name: "created_at",
        ...timestampColumnOptions(namespace),
      },
      expiresAt: {
        name: "expires_at",
        ...timestampColumnOptions(namespace),
      },
      consumedAt: {
        name: "consumed_at",
        ...timestampColumnOptions(namespace),
        nullable: true,
      },
    },
    uniques: [{
      name: tenancySchemaObjectName(namespace, "ux_external_tx_state"),
      columns: ["stateKey"],
    }],
    indices: [
      {
        name: tenancySchemaObjectName(namespace, "ix_external_tx_expiry"),
        columns: ["expiresAt", "stateKey"],
      },
    ],
  });
}
