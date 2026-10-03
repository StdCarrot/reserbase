import {
  createPublicCursorQuery,
  createPublicPage,
  requireIdentifier,
  type PublicCursorQuery,
  type PublicPage,
} from "@reserbase/core";

export function boundedManagementQuery(query: PublicCursorQuery) {
  const bounded = createPublicCursorQuery(query);
  if (bounded.cursor === null) {
    return Object.freeze({
      cursorIdentifier: null,
      limit: bounded.limit,
    });
  }
  const identifier = Buffer.from(bounded.cursor, "base64url").toString("utf8");
  if (Buffer.from(identifier, "utf8").toString("base64url") !== bounded.cursor) {
    throw new TypeError("Management cursor is invalid.");
  }
  return Object.freeze({
    cursorIdentifier: requireIdentifier(identifier),
    limit: bounded.limit,
  });
}

export function managementPage<T>(
  rows: readonly T[],
  limit: number,
  identifier: (row: T) => string,
): PublicPage<T> {
  const hasNextPage = rows.length > limit;
  const items = rows.slice(0, limit);
  return createPublicPage({
    items,
    nextCursor: hasNextPage
      ? Buffer.from(
          identifier(items[items.length - 1] as T),
          "utf8",
        ).toString("base64url")
      : null,
  });
}
