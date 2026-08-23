import { describe, expect, test } from "vitest";

import {
  createPublicCursorQuery,
  createPublicPage,
} from "../src/ports/public-operation-repositories.js";

describe("public operation repository query contracts", () => {
  test("applies the policy-owned default and maximum page sizes", () => {
    expect(createPublicCursorQuery({})).toEqual({ cursor: null, limit: 50 });
    expect(createPublicCursorQuery({ limit: 100, cursor: "YWJj" })).toEqual({
      cursor: "YWJj",
      limit: 100,
    });
    expect(() => createPublicCursorQuery({ limit: 101 })).toThrow(/100/);
    expect(() => createPublicCursorQuery({ limit: 0 })).toThrow(/positive/);
  });

  test("accepts only bounded opaque base64url cursors and plain query data", () => {
    expect(() => createPublicCursorQuery({ cursor: "organization-1:record-1" }))
      .toThrow(/opaque/i);
    expect(() => createPublicCursorQuery({ cursor: "a".repeat(2_049) }))
      .toThrow(/2048/);
    expect(() => createPublicCursorQuery({ cursor: "" })).toThrow(/opaque/i);
    expect(() => createPublicCursorQuery({ unknown: true } as never))
      .toThrow(/invalid fields/i);
    expect(() => createPublicCursorQuery(new Proxy({}, {}))).toThrow(/plain data/i);
  });

  test("creates immutable bounded pages with a stable next cursor", () => {
    const page = createPublicPage({
      items: [{ id: "a" }, { id: "b" }],
      nextCursor: "bmV4dA",
    });
    expect(page).toEqual({
      items: [{ id: "a" }, { id: "b" }],
      nextCursor: "bmV4dA",
    });
    expect(Object.isFrozen(page)).toBe(true);
    expect(Object.isFrozen(page.items)).toBe(true);
    expect(() => createPublicPage({
      items: Array.from({ length: 101 }, (_, index) => index),
      nextCursor: null,
    })).toThrow(/100/);
  });
});
