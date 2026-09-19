import type { JsonCompatibleValue } from "../policy/inherited-value.js";

const SENSITIVE_KEY_CONCEPTS = [
  "password",
  "token",
  "credential",
  "cookie",
  "secret",
] as const;

const SAFE_LEXICAL_CONCEPTS = [
  "tokenization",
  "secretary",
  "cookieconsent",
  "credentialid",
  "applicationpasswordid",
] as const;

function normalizedDenseKey(key: string): string {
  return key
    .normalize("NFKC")
    .normalize("NFKD")
    .replaceAll(/\p{M}+/gu, "")
    .replaceAll(/[^\p{L}\p{N}]+/gu, "")
    .toLowerCase();
}

function isSensitiveKey(key: string): boolean {
  let remaining = normalizedDenseKey(key);
  for (const safeConcept of SAFE_LEXICAL_CONCEPTS) {
    remaining = remaining.replaceAll(safeConcept, "");
  }
  return SENSITIVE_KEY_CONCEPTS.some((concept) => remaining.includes(concept));
}

export function rejectSensitiveJsonKeys(
  value: JsonCompatibleValue,
  label: string,
): void {
  if (value === null || typeof value !== "object") {
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      rejectSensitiveJsonKeys(entry, label);
    }
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (isSensitiveKey(key)) {
      throw new TypeError(`${label} contains a sensitive key.`);
    }
    rejectSensitiveJsonKeys(entry, label);
  }
}
