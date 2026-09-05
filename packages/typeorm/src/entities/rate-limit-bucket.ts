import { EntitySchema } from "typeorm";

import { namespaceTableName, type DatabaseNamespace } from "../namespace.js";
import {
  tenancySchemaObjectName,
  timestampColumnOptions,
} from "./tenancy-schema.js";

export interface RateLimitBucketRow {
  readonly bucketKey: string;
  readonly windowStartedAt: Date;
  readonly requestCount: number;
  readonly expiresAt: Date;
}

export const rateLimitBucketEntityName = "ReserbaseRateLimitBucket";
export const rateLimitBucketBaseTableName = "rate_limit_bucket";

export function createRateLimitBucketEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<RateLimitBucketRow>({
    name: rateLimitBucketEntityName,
    tableName: namespaceTableName(namespace, rateLimitBucketBaseTableName),
    ...(namespace.strategy === "schema" ? { schema: namespace.schema } : {}),
    ...(namespace.strategy === "database" ? { database: namespace.database } : {}),
    columns: {
      bucketKey: {
        name: "bucket_key",
        type: String,
        length: 64,
        primary: true,
      },
      windowStartedAt: {
        name: "window_started_at",
        ...timestampColumnOptions(namespace),
      },
      requestCount: {
        name: "request_count",
        type: "integer",
        unsigned: namespace.dialect === "mysql",
      },
      expiresAt: {
        name: "expires_at",
        ...timestampColumnOptions(namespace),
      },
    },
    checks: [{
      name: tenancySchemaObjectName(namespace, "ck_rate_limit_count"),
      expression: namespace.dialect === "mysql"
        ? "`request_count` >= 0"
        : '"request_count" >= 0',
    }],
    indices: [{
      name: tenancySchemaObjectName(namespace, "ix_rate_limit_expiry"),
      columns: ["expiresAt", "bucketKey"],
    }],
  });
}
