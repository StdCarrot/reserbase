import {
  resolveReferenceCredentialProtectionKey,
} from "@reserbase/example-shared/reference";

export { resolveReferenceCredentialProtectionKey };

export function resolveReferenceStorageKey(database: string, configured: string | undefined) {
  if (database !== ":memory:" && !configured) {
    throw new TypeError("Persistent reference storage requires RESERBASE_CREDENTIAL_PROTECTION_KEY.");
  }
  return resolveReferenceCredentialProtectionKey(configured);
}
