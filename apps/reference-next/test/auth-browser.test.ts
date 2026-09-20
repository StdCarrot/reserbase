import { afterEach, describe, expect, test } from "vitest";

import {
  destroyReferenceDataSource,
} from "../src/data-source.js";
import { referenceServerReserbase } from "../src/reserbase.js";

describe("reference authentication browser contract", () => {
  afterEach(async () => {
    await destroyReferenceDataSource();
  });

  test.each([
    ["sign-in", 'name="password"'],
    ["password-reset", 'name="password"'],
    ["totp", 'name="intent"'],
    ["recovery", 'name="code"'],
  ])("serves the protected %s form", async (path, expectedField) => {
    const response = await referenceServerReserbase.handle(new Request(
      `http://localhost:3000/api/reserbase/auth/interactions/${path}`,
    ));
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type"))
      .toBe("text/html; charset=utf-8");
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("content-security-policy"))
      .toContain("frame-ancestors 'none'");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("set-cookie")).toMatch(
      /__Host-reserbase_csrf=[^;]+; Path=\/; Max-Age=600; Secure; HttpOnly; SameSite=Lax/u,
    );
    expect(html).toContain('name="csrfToken"');
    expect(html).toContain(expectedField);
  });

  test("does not render consent without provider-owned interaction state", async () => {
    const response = await referenceServerReserbase.handle(new Request(
      "http://localhost:3000/api/reserbase/auth/interactions/consent",
    ));

    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.text()).toBe("");
  });
});
