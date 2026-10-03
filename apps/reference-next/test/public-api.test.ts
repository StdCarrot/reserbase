import { afterAll, describe, expect, test } from "vitest";

import {
  DELETE,
  GET,
  HEAD,
  OPTIONS,
  PATCH,
  POST,
  PUT,
  runtime,
} from "../app/api/reserbase/[[...path]]/route.js";
import { destroyReferenceDataSource } from "../src/data-source.js";
import { referenceNextReserbase } from "../src/reserbase.js";

describe("reference public API route", () => {
  afterAll(destroyReferenceDataSource);

  test("exports the Node.js route boundary from the shared composition", () => {
    expect(runtime).toBe("nodejs");
    expect({ GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS }).toEqual({
      GET: referenceNextReserbase.GET,
      POST: referenceNextReserbase.POST,
      PUT: referenceNextReserbase.PUT,
      PATCH: referenceNextReserbase.PATCH,
      DELETE: referenceNextReserbase.DELETE,
      HEAD: referenceNextReserbase.HEAD,
      OPTIONS: referenceNextReserbase.OPTIONS,
    });
  });

  test("preserves request identifiers through the production host shim", async () => {
    const response = await GET(new Request(
      "https://example.test/api/reserbase/health",
      { headers: { "x-request-id": "reference-public-api" } },
    ));

    expect(response.status).toBe(200);
    expect(response.headers.get("x-reserbase-reference-composition")).toBeTruthy();
    await expect(response.json()).resolves.toEqual({
      components: [{ name: "reference-database", status: "available" }],
    });
  });

  test("routes ordinary management requests through authorization", async () => {
    const response = await GET(new Request(
      "https://example.test/api/reserbase/v1/system/users",
      {
        headers: {
          accept: "application/json",
          "x-request-id": "reference-public-management",
        },
      },
    ));

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({
      code: "AUTHENTICATED_PRINCIPAL_REQUIRED",
      requestId: "reference-public-management",
    });
  });
});
