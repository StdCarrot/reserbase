const PUBLIC_MOUNT_PATH_KEYS = [
  "apiPath",
  "administrationPath",
  "caldavPath",
] as const;

const DEFAULT_PUBLIC_MOUNT_PATHS = Object.freeze({
  apiPath: "/api/reserbase/v1",
  administrationPath: "/admin/reserbase",
  caldavPath: "/reserbase/dav",
});

const PATH_BASE = new URL("https://reserbase.invalid/");
const ENCODED_SEPARATOR = /%(?:2f|5c)/i;
const INVALID_PERCENT_ESCAPE = /%(?![0-9a-f]{2})/i;
const acceptedMountPaths = new WeakSet<object>();

export interface PublicMountPaths {
  readonly apiPath: string;
  readonly administrationPath: string;
  readonly caldavPath: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidConfiguration(): never {
  throw new TypeError("Public mount path configuration is invalid");
}

function invalidPath(): never {
  throw new TypeError("Public mount paths must be canonical absolute paths");
}

function canonicalPath(value: unknown) {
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
    invalidPath();
  }

  const parsed = new URL(value, PATH_BASE);
  if (
    parsed.origin !== PATH_BASE.origin
    || parsed.pathname !== value
    || parsed.search !== ""
    || parsed.hash !== ""
  ) {
    invalidPath();
  }

  return value;
}

function pathsOverlap(left: string, right: string) {
  return left === right
    || left.startsWith(`${right}/`)
    || right.startsWith(`${left}/`);
}

export function createPublicMountPaths(
  input: Partial<PublicMountPaths> = {},
): PublicMountPaths {
  if (!isObject(input)) {
    invalidConfiguration();
  }
  if (acceptedMountPaths.has(input)) {
    return input as unknown as PublicMountPaths;
  }
  if (Reflect.ownKeys(input).some((key) => (
    typeof key !== "string"
    || !PUBLIC_MOUNT_PATH_KEYS.includes(key as typeof PUBLIC_MOUNT_PATH_KEYS[number])
  ))) {
    invalidConfiguration();
  }

  const resolved = {
    apiPath: canonicalPath(input.apiPath ?? DEFAULT_PUBLIC_MOUNT_PATHS.apiPath),
    administrationPath: canonicalPath(
      input.administrationPath ?? DEFAULT_PUBLIC_MOUNT_PATHS.administrationPath,
    ),
    caldavPath: canonicalPath(
      input.caldavPath ?? DEFAULT_PUBLIC_MOUNT_PATHS.caldavPath,
    ),
  };
  const values = Object.values(resolved);
  if (values.some((left, index) => (
    values.slice(index + 1).some((right) => pathsOverlap(left, right))
  ))) {
    throw new TypeError("Public mount paths must not overlap");
  }

  const paths = Object.freeze(resolved);
  acceptedMountPaths.add(paths);
  return paths;
}
