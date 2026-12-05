import { canonicalMountPath } from "./canonical-mount-path.js";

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
    apiPath: canonicalMountPath(input.apiPath ?? DEFAULT_PUBLIC_MOUNT_PATHS.apiPath),
    administrationPath: canonicalMountPath(
      input.administrationPath ?? DEFAULT_PUBLIC_MOUNT_PATHS.administrationPath,
    ),
    caldavPath: canonicalMountPath(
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
