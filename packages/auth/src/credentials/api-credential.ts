import { randomBytes, randomUUID } from "node:crypto";

import {
  credentialDigest,
  type CredentialProtectionContext,
} from "./credential-protection.js";

export type ApiCredentialSubjectKind = "USER" | "SERVICE_PRINCIPAL";

const scopePattern = /^[a-z][a-z0-9._-]*:[a-z][a-z0-9._-]*$/u;

export function validateCredentialScopes(scopes: readonly string[]) {
  if (
    !Array.isArray(scopes)
    || scopes.length === 0
    || scopes.length > 32
    || scopes.some((scope) => (
      typeof scope !== "string"
      || Array.from(scope).length > 64
      || !scopePattern.test(scope)
    ))
    || new Set(scopes).size !== scopes.length
  ) {
    throw new TypeError("Credential scopes are invalid.");
  }
  return Object.freeze([...scopes].sort());
}

export function issueOpaqueApiCredential(
  protection: CredentialProtectionContext,
) {
  const credentialId = randomUUID();
  const secret = `rb_api_${credentialId}.${randomBytes(32).toString("base64url")}`;
  return Object.freeze({
    credentialId,
    secret,
    secretHash: credentialDigest(
      protection,
      "api-credential",
      secret,
    ),
  });
}

export function parseOpaqueApiCredential(value: string) {
  const match = /^rb_api_([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/u
    .exec(value);
  return match === null ? undefined : Object.freeze({
    credentialId: match[1]!,
    secret: value,
  });
}
