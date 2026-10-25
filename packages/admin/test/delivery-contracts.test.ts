import { describe, expect, test } from "vitest";

import {
  DELIVERY_ADMIN_PAGES,
  DELIVERY_ADMIN_OPERATION_OWNERSHIP,
} from "../src/index.js";

describe("Stage 5 delivery administration ownership", () => {
  test("observes one production administration owner for every declared operation", () => {
    expect(DELIVERY_ADMIN_OPERATION_OWNERSHIP).toHaveLength(26);
    expect(new Set(DELIVERY_ADMIN_OPERATION_OWNERSHIP.map(
      ({ operationId }) => operationId,
    )).size).toBe(26);
    const pageIds = new Set(DELIVERY_ADMIN_PAGES.map(({ id }) => id));
    expect(DELIVERY_ADMIN_OPERATION_OWNERSHIP.every(
      ({ administrationPageId }) => pageIds.has(administrationPageId),
    )).toBe(true);
    expect(DELIVERY_ADMIN_OPERATION_OWNERSHIP.every(
      ({ controlPageIds }) => (
        new Set(controlPageIds).size === controlPageIds.length
        && controlPageIds.every((pageId) => pageIds.has(pageId))
      ),
    )).toBe(true);
    expect(DELIVERY_ADMIN_OPERATION_OWNERSHIP.map(({ operationId }) => operationId))
      .toEqual(DELIVERY_ADMIN_PAGES.flatMap(({ operationIds }) => operationIds));
  });
});
