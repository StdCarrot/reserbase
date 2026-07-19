import { createHash } from "node:crypto";

import {
  validateDatabaseNamespace,
  type DatabaseNamespace,
} from "./namespace.js";

const fingerprintVersion = "v1";

function canonicalNamespace(namespace: DatabaseNamespace) {
  const validatedNamespace = validateDatabaseNamespace(namespace);

  if (validatedNamespace.strategy === "schema") {
    return [
      fingerprintVersion,
      validatedNamespace.dialect,
      validatedNamespace.strategy,
      validatedNamespace.schema,
    ].join("|");
  }

  if (validatedNamespace.strategy === "database") {
    return [
      fingerprintVersion,
      validatedNamespace.dialect,
      validatedNamespace.strategy,
      validatedNamespace.database,
    ].join("|");
  }

  return [
    fingerprintVersion,
    validatedNamespace.dialect,
    validatedNamespace.strategy,
    validatedNamespace.tablePrefix,
  ].join("|");
}

export function databaseNamespaceFingerprint(namespace: DatabaseNamespace) {
  return createHash("sha256")
    .update(canonicalNamespace(namespace), "utf8")
    .digest("hex");
}
