import type { EntitySchema } from "typeorm";

import { createCompatibilityProofEntity } from "./compatibility-proof.js";
import type { DatabaseNamespace } from "../namespace.js";

export function createReserbaseEntities(
  namespace: DatabaseNamespace,
): EntitySchema[] {
  const entities = [createCompatibilityProofEntity(namespace)];

  Object.freeze(entities);
  return entities;
}
