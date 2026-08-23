import { describe, expect, test } from "vitest";

import { createPublicMountPaths } from "../src/public-mount-paths.js";

describe("public mount paths", () => {
  test("creates the canonical immutable defaults", () => {
    const paths = createPublicMountPaths();

    expect(paths).toEqual({
      apiPath: "/api/reserbase/v1",
      administrationPath: "/admin/reserbase",
      caldavPath: "/reserbase/dav",
    });
    expect(Object.keys(paths)).toEqual([
      "apiPath",
      "administrationPath",
      "caldavPath",
    ]);
    expect(Object.isFrozen(paths)).toBe(true);
  });

  test("resolves partial custom paths and retains an accepted path object", () => {
    const paths = createPublicMountPaths({
      apiPath: "/booking/api/v2",
      administrationPath: "/operations",
      caldavPath: "/calendar/dav",
    });

    expect(createPublicMountPaths({ apiPath: "/booking/api/v2" })).toEqual({
      apiPath: "/booking/api/v2",
      administrationPath: "/admin/reserbase",
      caldavPath: "/reserbase/dav",
    });
    expect(createPublicMountPaths(paths)).toBe(paths);
  });

  test.each([
    "api/reserbase/v1",
    "/",
    "/api/reserbase/v1/",
    "/api/reserbase/v1?view=open",
    "/api/reserbase/v1#open",
    "/api/./reserbase",
    "/api/../reserbase",
    "/api/%2e/reserbase",
    "/api/%2E%2E/reserbase",
    "/api//reserbase",
    "/api/%2f/reserbase",
    "/api/%2F/reserbase",
    "/api/%5c/reserbase",
    "/api/%5C/reserbase",
    String.raw`/api\reserbase`,
    String.raw`\\other.example\api`,
    "//other.example/api",
    "https://other.example/api",
  ])("rejects non-canonical path %s", (apiPath) => {
    expect(() => createPublicMountPaths({ apiPath })).toThrowError(
      new TypeError("Public mount paths must be canonical absolute paths"),
    );
  });

  test("rejects non-string and unknown values", () => {
    expect(() => createPublicMountPaths({ apiPath: 7 as never }))
      .toThrowError(new TypeError(
        "Public mount paths must be canonical absolute paths",
      ));
    expect(() => createPublicMountPaths({
      apiPath: "/api/custom",
      extraPath: "/extra",
    } as never)).toThrowError(new TypeError(
      "Public mount path configuration is invalid",
    ));
  });

  test.each([
    {
      apiPath: "/reserbase",
      administrationPath: "/reserbase/admin",
      caldavPath: "/calendar",
    },
    {
      apiPath: "/api",
      administrationPath: "/admin",
      caldavPath: "/api/dav",
    },
    {
      apiPath: "/same",
      administrationPath: "/same",
      caldavPath: "/calendar",
    },
  ])("rejects overlapping mounts %#", (input) => {
    expect(() => createPublicMountPaths(input)).toThrowError(new TypeError(
      "Public mount paths must not overlap",
    ));
  });

  test("does not confuse segment prefixes with overlap", () => {
    expect(createPublicMountPaths({
      apiPath: "/reserbase-api",
      administrationPath: "/reserbase-admin",
      caldavPath: "/reserbase-dav",
    })).toEqual({
      apiPath: "/reserbase-api",
      administrationPath: "/reserbase-admin",
      caldavPath: "/reserbase-dav",
    });
  });
});
