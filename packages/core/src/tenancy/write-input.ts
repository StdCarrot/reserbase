const IDENTIFIER_MAXIMUM_LENGTH = 64;
const DISPLAY_NAME_MAXIMUM_LENGTH = 255;
const POLICY_KEY_MAXIMUM_LENGTH = 128;

function requireBoundedText(
  value: unknown,
  label: string,
  maximumLength: number,
): string {
  if (
    typeof value !== "string"
    || value.trim().length === 0
    || Array.from(value).length > maximumLength
  ) {
    throw new TypeError(
      `${label} must contain 1 through ${maximumLength} characters.`,
    );
  }
  return value;
}

export function requireIdentifier(value: unknown): string {
  return requireBoundedText(value, "Identifier", IDENTIFIER_MAXIMUM_LENGTH);
}

export function requireDisplayName(value: unknown): string {
  return requireBoundedText(
    value,
    "Display name",
    DISPLAY_NAME_MAXIMUM_LENGTH,
  );
}

export function requirePolicyKey(value: unknown): string {
  return requireBoundedText(value, "Policy key", POLICY_KEY_MAXIMUM_LENGTH);
}
