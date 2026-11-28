import { expect, test } from "vitest";

import { resolveRateLimitConfig } from "../src/http/rate-limit.js";

const anonymousContext = {
  principal: { kind: "anonymous" },
  locale: "en",
  timeZone: "UTC",
  requestId: "request",
  permissions: [],
} as const;

test("shares the anonymous quota across origins within the same organization", () => {
  const { key } = resolveRateLimitConfig(undefined);
  const firstOrigin = new Request("https://bookings.example.test/api");
  const secondOrigin = new Request("https://booking.example.org/api");
  const first = { ...anonymousContext, organizationId: "organization-a" };
  const second = { ...anonymousContext, organizationId: "organization-b" };

  expect(key(firstOrigin, first)).toBe(key(secondOrigin, first));
  expect(key(firstOrigin, first)).not.toBe(key(firstOrigin, second));
  expect(key(firstOrigin, first)).not.toBe(key(firstOrigin, anonymousContext));
});
