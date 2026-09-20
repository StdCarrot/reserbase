import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";

import {
  ADMIN_CAPABILITY_PERMISSIONS,
  AdminApp,
  AdminPublicClientError,
  CORE_ADMIN_PAGES,
  PolicyOverrideForm,
  createAdminNavigation,
  createAdminPublicClient,
  createPolicyOverrideValue,
} from "../src/index.js";

function capabilities(...granted: readonly string[]) {
  return Object.freeze(Object.fromEntries(
    Object.keys(ADMIN_CAPABILITY_PERMISSIONS).map((capability) => [
      capability,
      granted.includes(capability),
    ]),
  ));
}

describe("administration navigation", () => {
  test("covers every core and identity administration area", () => {
    expect(CORE_ADMIN_PAGES.map(({ id }) => id)).toEqual([
      "organization",
      "scopes",
      "memberships",
      "resources",
      "services",
      "offerings",
      "schedules",
      "occurrences",
      "bookings",
      "approvals",
      "assignments",
      "audit",
      "users",
      "sessions",
      "credentials",
      "oauth-clients",
      "signing-keys",
      "multi-factor",
    ]);
  });

  test("filters identity administration by read and manage capabilities", () => {
    const navigation = createAdminNavigation({
      mountPath: "/operations",
      capabilities: capabilities(
        "userRead",
        "sessionRead",
        "oauthClientRead",
      ),
    });
    expect(navigation.map(({ id }) => id)).toEqual([
      "users",
      "sessions",
      "oauth-clients",
    ]);
    expect(ADMIN_CAPABILITY_PERMISSIONS.sessionManage)
      .toBe("reserbase.auth-session.manage");
    expect(ADMIN_CAPABILITY_PERMISSIONS.multiFactorManage)
      .toBe("reserbase.multi-factor.manage");
  });

  test("requires each page's declared permission-derived capability", () => {
    const navigation = createAdminNavigation({
      mountPath: "/operations",
      capabilities: capabilities(
        "organizationRead",
        "scopeRead",
        "bookingApprove",
      ),
    });

    expect(navigation.map(({ id, href }) => ({ id, href }))).toEqual([
      { id: "organization", href: "/operations/organization" },
      { id: "scopes", href: "/operations/scopes" },
      { id: "approvals", href: "/operations/approvals" },
    ]);
    expect(ADMIN_CAPABILITY_PERMISSIONS.bookingApprove).toBe(
      "reserbase.booking.approve",
    );
  });

  test("does not render administration capability grants for an anonymous session", () => {
    const html = renderToStaticMarkup(<AdminApp
      apiBaseUrl="https://example.test/api/reserbase/v1"
      mountPath="/operations"
      currentPath="/operations/scopes"
      session={{
        authenticated: false,
        locale: "en",
        timeZone: "UTC",
        requestId: "request-anonymous",
        capabilities: capabilities("scopeRead", "scopeManage"),
      }}
      initialState={{ status: "ready" }}
    />);

    expect(html).toContain("No administration sections are available.");
    expect(html).not.toContain("Create scope");
  });

  test("renders a registered extension page with only the public client and bounded session", () => {
    const render = vi.fn(({ session }: { session: { organizationId?: string } }) => (
      <p>Fleet extension for {session.organizationId}</p>
    ));
    const session = {
      authenticated: true,
      principalId: "principal-one",
      organizationId: "organization-one",
      locale: "en",
      timeZone: "UTC",
      requestId: "request-extension",
      capabilities: { extensionFleetManage: true },
    } as const;
    const html = renderToStaticMarkup(<AdminApp
      apiBaseUrl="https://example.test/api/reserbase/v1"
      mountPath="/operations"
      currentPath="/operations/extensions/fleet/vehicles"
      session={session}
      initialState={{ status: "ready" }}
      extensionPages={[{
        id: "extension.fleet.vehicles",
        extensionName: "fleet",
        name: "vehicles",
        label: "Fleet vehicles",
        path: "/extensions/fleet/vehicles",
        capability: "extensionFleetManage",
        render,
      }]}
    />);

    expect(html).toContain('href="/operations/extensions/fleet/vehicles"');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain("Fleet extension for organization-one");
    expect(render).toHaveBeenCalledWith(
      expect.objectContaining({
        client: expect.objectContaining({
          query: expect.any(Function),
          createMutation: expect.any(Function),
        }),
        session,
      }),
      undefined,
    );
    expect(JSON.stringify(render.mock.calls)).not.toContain("permissions");
  });
});

describe("administration public client", () => {
  test("reuses one idempotency key and same-origin proof across retries", async () => {
    const requests: Request[] = [];
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const request = input instanceof Request ? input : new Request(input);
      requests.push(request);
      if (requests.length === 1) {
        return Response.json({
          code: "CONTENTION_RETRY_EXHAUSTED",
          message: "Localized text is not program state.",
          requestId: "request-one",
        }, { status: 503 });
      }
      return Response.json({ state: "VALUE" });
    });
    const client = createAdminPublicClient({
      apiBaseUrl: "https://example.test/api/reserbase/v1",
      organizationId: "organization-one",
      csrfToken: "csrf-one",
      fetch,
      createIdempotencyKey: () => "mutation-one",
    });
    const mutation = client.createMutation("policy.putOverride");
    const input = {
      body: {
        ownerKind: "SCOPE",
        ownerId: "scope-one",
        policyKey: "capacity",
        value: { state: "UNLIMITED" },
      },
    } as const;

    await expect(mutation.submit(input)).rejects.toMatchObject({
      code: "CONTENTION_RETRY_EXHAUSTED",
      requestId: "request-one",
      retryable: true,
    });
    await expect(mutation.submit(input)).resolves.toEqual({ state: "VALUE" });
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.headers.get("idempotency-key")).toBe("mutation-one");
      expect(request.headers.get("x-organization-id")).toBe("organization-one");
      expect(request.headers.get("x-csrf-token")).toBe("csrf-one");
    }
  });

  test("normalizes stable error fields without branching on its message", async () => {
    const client = createAdminPublicClient({
      apiBaseUrl: "https://example.test/api/reserbase/v1",
      fetch: async () => Response.json({
        code: "AUTHORIZATION_DENIED",
        message: "권한이 없습니다.",
        requestId: "request-denied",
      }, { status: 403 }),
    });

    const error = await client.query("organization.read").catch(
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(AdminPublicClientError);
    expect(error).toMatchObject({
      code: "AUTHORIZATION_DENIED",
      requestId: "request-denied",
      retryable: false,
      status: 403,
    });
  });
});

describe("administration policy and application views", () => {
  test("keeps INHERIT, VALUE, DISABLED, and UNLIMITED distinct", () => {
    expect(createPolicyOverrideValue("INHERIT", "ignored")).toEqual({
      state: "INHERIT",
    });
    expect(createPolicyOverrideValue("VALUE", "30")).toEqual({
      state: "VALUE",
      value: 30,
    });
    expect(createPolicyOverrideValue("DISABLED", "ignored")).toEqual({
      state: "DISABLED",
    });
    expect(createPolicyOverrideValue("UNLIMITED", "ignored")).toEqual({
      state: "UNLIMITED",
    });
  });

  test("renders labeled policy controls with the resolved value and source", () => {
    const html = renderToStaticMarkup(<PolicyOverrideForm
      ownerKind="SCOPE"
      ownerId="scope-one"
      policyKey="capacity"
      resolved={{
        state: "VALUE",
        value: 4,
        source: { ownerKind: "ORGANIZATION", ownerId: "organization-one" },
      }}
    />);

    expect(html).toContain('<label for="policy-state">Override state</label>');
    expect(html).toContain('<option value="INHERIT"');
    expect(html).toContain('<option value="VALUE"');
    expect(html).toContain('<option value="DISABLED"');
    expect(html).toContain('<option value="UNLIMITED"');
    expect(html).toContain("Resolved value: 4");
    expect(html).toContain("Source: ORGANIZATION organization-one");
    expect(html).toContain('aria-describedby="policy-value-help"');
  });

  test("renders permission-filtered navigation and explicit loading, error, and retry states", () => {
    const session = {
      authenticated: true,
      principalId: "principal-one",
      organizationId: "organization-one",
      locale: "en",
      timeZone: "UTC",
      requestId: "request-one",
      capabilities: capabilities("scopeRead", "policyRead", "policyManage"),
    } as const;
    const loading = renderToStaticMarkup(<AdminApp
      apiBaseUrl="https://example.test/api/reserbase/v1"
      mountPath="/operations"
      currentPath="/operations/scopes"
      session={session}
      initialState={{ status: "loading" }}
    />);
    const failed = renderToStaticMarkup(<AdminApp
      apiBaseUrl="https://example.test/api/reserbase/v1"
      mountPath="/operations"
      currentPath="/operations/scopes"
      session={session}
      initialState={{
        status: "error",
        code: "CONTENTION_RETRY_EXHAUSTED",
        requestId: "request-two",
        retryable: true,
      }}
    />);

    expect(loading).toContain('aria-current="page"');
    expect(loading).toContain('aria-live="polite"');
    expect(loading).toContain("Loading administration data");
    expect(failed).toContain("CONTENTION_RETRY_EXHAUSTED");
    expect(failed).toContain("Retry");
    expect(failed).toContain('aria-describedby="admin-operation-error"');
    expect(failed).not.toContain("organization-one</a>");
  });
});
