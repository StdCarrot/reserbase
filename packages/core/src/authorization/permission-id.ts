const PERMISSION_SEGMENT = /^[a-z](?:[a-z0-9]|-(?=[a-z0-9])){0,63}$/;

function invalidPermissionId(): never {
  throw new TypeError("permissionId must use the Reserbase permission grammar.");
}

export function createPermissionId(input: string): string {
  if (typeof input !== "string" || input.normalize("NFKC") !== input) {
    return invalidPermissionId();
  }
  const segments = input.split(".");
  if (segments[0] !== "reserbase") {
    return invalidPermissionId();
  }
  const extensionPermission = segments[1] === "extension";
  if (
    (extensionPermission && segments.length !== 4)
    || (!extensionPermission && segments.length !== 3)
    || segments.slice(1).some((segment) => !PERMISSION_SEGMENT.test(segment))
  ) {
    return invalidPermissionId();
  }
  return input;
}
