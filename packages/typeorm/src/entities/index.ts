import type { EntitySchema } from "typeorm";

import { createCompatibilityProofEntity } from "./compatibility-proof.js";
import { createProtocolProtectionGuardEntity } from "./protocol-protection-guard.js";
import { createProtocolRecordEntity } from "./protocol-record.js";
import type { DatabaseNamespace } from "../namespace.js";

export function createReserbaseEntities(
  namespace: DatabaseNamespace,
): EntitySchema[] {
  const entities = [
    createCompatibilityProofEntity(namespace),
    createProtocolProtectionGuardEntity(namespace),
    createProtocolRecordEntity(namespace),
  ];

  Object.freeze(entities);
  return entities;
}
