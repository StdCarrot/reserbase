import { describe, expect, test, vi } from "vitest";

import {
  createDavHeaderAuthenticator,
  type DavAuthenticationContext,
} from "../src/index.js";

const context = Object.freeze({
  credentialId: "credential-1",
  organizationId: "organization-1",
  principalId: "principal-1",
  scopes: Object.freeze([
    "calendar:read",
    "calendar:write",
  ] as const),
}) satisfies DavAuthenticationContext;

describe("CalDAV authorization header authentication", () => {
  test("accepts a suitable bearer token through the configured verifier", async () => {
    const verifyBearer = vi.fn(async () => context);
    const authenticate = createDavHeaderAuthenticator({
      verifyApplicationPassword: vi.fn(),
      verifyBearer,
    });

    await expect(authenticate(new Request("https://example.test/dav", {
      headers: { authorization: "Bearer signed-access-token" },
    }))).resolves.toEqual(context);
    expect(verifyBearer).toHaveBeenCalledWith("signed-access-token");
  });

  test.each(["-", "_"])("accepts an OAuth credential identifier starting with %s", async (prefix) => {
    const verified = { ...context, credentialId: `${prefix}${"A".repeat(42)}` };
    const authenticate = createDavHeaderAuthenticator({
      verifyApplicationPassword: vi.fn(),
      verifyBearer: async () => verified,
    });

    await expect(authenticate(new Request("https://example.test/dav", {
      headers: { authorization: "Bearer signed-access-token" },
    }))).resolves.toEqual(verified);
  });

  test.each([
    ["credential length", { credentialId: "A".repeat(65) }],
    ["credential separators", { credentialId: "oauth/credential" }],
    ["credential controls", { credentialId: "oauth-control\n" }],
    ["tenant path format", { organizationId: "_organization-1" }],
    ["principal path format", { principalId: "-principal-1" }],
  ] as const)("rejects invalid %s from the verifier", async (_condition, fields) => {
    const authenticate = createDavHeaderAuthenticator({
      verifyApplicationPassword: vi.fn(),
      verifyBearer: async () => ({ ...context, ...fields }),
    });

    await expect(authenticate(new Request("https://example.test/dav", {
      headers: { authorization: "Bearer signed-access-token" },
    }))).rejects.toThrow("CalDAV credential verifier returned an invalid context.");
  });

  test("decodes tenant and principal from Basic username and delegates only the application password", async () => {
    const verifyApplicationPassword = vi.fn(async () => context);
    const authenticate = createDavHeaderAuthenticator({
      verifyApplicationPassword,
      verifyBearer: vi.fn(),
    });
    const encoded = Buffer.from(
      "organization-1/principal-1:rb_cal_fixture",
      "utf8",
    ).toString("base64");

    await expect(authenticate(new Request("https://example.test/dav", {
      headers: { authorization: `Basic ${encoded}` },
    }))).resolves.toEqual(context);
    expect(verifyApplicationPassword).toHaveBeenCalledWith({
      applicationPassword: "rb_cal_fixture",
      organizationId: "organization-1",
      principalId: "principal-1",
    });
  });

  test.each([
    "Basic cHJpbmNpcGFsOnByaW1hcnktcGFzc3dvcmQ=",
    "Basic malformed",
    "Digest fixture",
    "",
  ])("rejects unsupported, malformed, or primary credentials: %s", async (
    authorization,
  ) => {
    const authenticate = createDavHeaderAuthenticator({
      verifyApplicationPassword: async () => undefined,
      verifyBearer: async () => undefined,
    });
    const headers = authorization === "" ? {} : { authorization };

    await expect(authenticate(new Request("https://example.test/dav", {
      headers,
    }))).resolves.toBeUndefined();
  });
});
