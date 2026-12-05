const PATH_BASE = new URL("https://reserbase.invalid/");
const ENCODED_SEPARATOR = /%(?:2f|5c)/i;
const INVALID_PERCENT_ESCAPE = /%(?![0-9a-f]{2})/i;

export function canonicalMountPath(value: unknown): string {
  if (
    typeof value !== "string"
    || value.length < 2
    || !value.startsWith("/")
    || value.endsWith("/")
    || value.includes("//")
    || value.includes("\\")
    || value.includes("?")
    || value.includes("#")
    || ENCODED_SEPARATOR.test(value)
    || INVALID_PERCENT_ESCAPE.test(value)
  ) {
    throw new TypeError("Public mount paths must be canonical absolute paths");
  }

  const parsed = new URL(value, PATH_BASE);
  if (
    parsed.origin !== PATH_BASE.origin
    || parsed.pathname !== value
    || parsed.search !== ""
    || parsed.hash !== ""
  ) {
    throw new TypeError("Public mount paths must be canonical absolute paths");
  }

  return value;
}
