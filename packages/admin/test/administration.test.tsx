/** @vitest-environment happy-dom */

import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";

import { VehiclePage } from "../../../examples/auto-service/src/vehicle-page.js";
import { CORE_ROUTES } from "../../server/src/http/core-routes.js";
import { readJsonObject } from "../../server/src/http/request-schema.js";

import {
  ADMIN_CAPABILITY_PERMISSIONS,
  AdminApp,
  AdminPublicClientError,
  CORE_ADMIN_PAGES,
  CoreAdminPage,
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

const credentialMetadata = {
  organizationId: "organization-one",
  principalId: "principal-one",
  subjectKind: "USER",
  label: "Automation",
  scopes: ["api:read"],
  createdAt: "2026-08-01T00:00:00Z",
  expiresAt: null,
  lastUsedAt: null,
  revokedAt: null,
};

function issuedCredential(credentialId: string, secret: string) {
  return Response.json({ resource: { ...credentialMetadata, credentialId }, secret }, { status: 201 });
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
      "waitlists",
      "webhooks",
      "payments",
      "refunds",
      "notification-templates",
      "provider-state",
      "dead-letters",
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

  test("uses canonical mount paths in navigation", () => {
    const input = { capabilities: capabilities("bookingRead") };
    expect(createAdminNavigation({ ...input, mountPath: "/ops/%C3%A9" })[0]?.href)
      .toBe("/ops/%C3%A9/bookings");
    expect(() => createAdminNavigation({ ...input, mountPath: "/ops/." })).toThrow(TypeError);
  });

  test("keeps the read-only webhook page available and hides unavailable controls", () => {
    const html = renderToStaticMarkup(<AdminApp
      apiBaseUrl="https://example.test/api/reserbase/v1"
      mountPath="/operations"
      currentPath="/operations/webhooks"
      availableOperations={["webhookSubscription.inspect"]}
      session={{
        authenticated: true,
        principalId: "principal-one",
        organizationId: "organization-one",
        locale: "en",
        timeZone: "UTC",
        requestId: "request-one",
        capabilities: capabilities("webhookRead", "webhookManage"),
      }}
    />);
    expect(html).toContain('href="/operations/webhooks"');
    expect(html.match(/<form\b/gu)).toHaveLength(1);
    expect(html).toContain("Inspect webhook deliveries");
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

  test("does not generate, attach, or retain idempotency keys for one-time issuance", async () => {
    const requests: Request[] = [];
    const createIdempotencyKey = vi.fn(() => "must-not-be-created");
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const request = input instanceof Request ? input : new Request(input);
      requests.push(request);
      const secret = `raw-secret-${requests.length}`;
      if (request.url.endsWith("/credentials/api")) return issuedCredential("api-credential-one", secret);
      if (request.url.endsWith("/credentials/caldav")) {
        const { subjectKind: _subjectKind, ...common } = credentialMetadata;
        return Response.json({ resource: { ...common, applicationPasswordId: "password-one" }, secret }, { status: 201 });
      }
      return Response.json({
        resource: {
          clientId: "oauth-one", clientType: "CONFIDENTIAL", scopes: ["api:read"],
          redirectUris: [], grantTypes: ["client_credentials"],
        },
        secret,
      }, { status: 201 });
    });
    const client = createAdminPublicClient({
      apiBaseUrl: "https://example.test/api/reserbase/v1",
      fetch,
      createIdempotencyKey,
    });

    for (const operationId of [
      "apiCredential.create",
      "applicationPassword.create",
      "oauthClient.create",
    ] as const) {
      const mutation = client.createMutation(operationId);
      expect(mutation.resultPolicy).toBe("ONE_TIME_SECRET");
      expect("idempotencyKey" in mutation).toBe(false);
      await expect(mutation.submit({
        body: { label: operationId },
      })).resolves.toMatchObject({
        secret: expect.stringMatching(/^raw-secret-/),
      });
    }

    expect(createIdempotencyKey).not.toHaveBeenCalled();
    expect(requests).toHaveLength(3);
    expect(requests.every((request) => (
      request.headers.get("idempotency-key") === null
    ))).toBe(true);
  });
});

describe("administration policy and application views", () => {
  test("executes a path-bound webhook query and renders its public result", async () => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const requests: Request[] = [];
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const request = input instanceof Request ? input : new Request(input);
      requests.push(request);
      return Response.json({
        subscriptionId: "webhook-query-one",
        state: "ACTIVE",
      });
    });
    vi.stubGlobal("fetch", fetch);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<AdminApp
        apiBaseUrl="https://example.test/api/reserbase/v1"
        mountPath="/operations"
        currentPath="/operations/webhooks"
        session={{
          authenticated: true,
          principalId: "principal-webhook-query",
          organizationId: "organization-webhook-query",
          locale: "en",
          timeZone: "UTC",
          requestId: "request-webhook-query",
          capabilities: capabilities("webhookRead"),
        }}
        initialState={{ status: "ready" }}
      />));
      const form = container.querySelector<HTMLFormElement>(
        '[aria-labelledby="admin-query-webhookSubscription-read-title"]',
      );
      if (form === null) throw new TypeError("Webhook query form is missing.");
      form.querySelector<HTMLInputElement>('[name="subscriptionId"]')!.value =
        "webhook-query-one";
      await act(async () => {
        form.dispatchEvent(new Event("submit", {
          bubbles: true,
          cancelable: true,
        }));
        await Promise.resolve();
      });

      expect(requests).toHaveLength(1);
      expect(requests[0]!.method).toBe("GET");
      expect(requests[0]!.url).toBe(
        "https://example.test/api/reserbase/v1/webhook-subscriptions/webhook-query-one",
      );
      expect(container.textContent).toContain("webhook-query-one");
      expect(container.textContent).toContain("ACTIVE");
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
      globalThis.IS_REACT_ACT_ENVIRONMENT = false;
    }
  });

  test("clears one-time secrets across real component lifecycle transitions", async () => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const pending: Array<(response: Response) => void> = [];
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const request = input instanceof Request ? input : new Request(input);
      if (request.method === "GET") return Response.json([]);
      return new Promise<Response>((resolve) => pending.push(resolve));
    });
    vi.stubGlobal("fetch", fetch);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const session = {
      authenticated: true,
      principalId: "principal-one",
      organizationId: "organization-one",
      locale: "en",
      timeZone: "UTC",
      requestId: "request-one",
      capabilities: capabilities(
        "apiCredentialRead",
        "apiCredentialManage",
        "oauthClientRead",
      ),
    } as const;
    const renderCredentials = (clientSession = session) => root.render(<AdminApp
      apiBaseUrl="https://example.test/api/reserbase/v1"
      mountPath="/operations"
      currentPath="/operations/credentials"
      session={clientSession}
      initialState={{ status: "ready", data: [] }}
    />);
    const submitCredential = async (label: string) => {
      const form = container.querySelector<HTMLFormElement>(
        'form[aria-labelledby="admin-form-apiCredential-create-title"]',
      );
      if (form === null) throw new TypeError("Credential form is missing.");
      form.querySelector<HTMLInputElement>('[name="label"]')!.value = label;
      form.querySelector<HTMLTextAreaElement>('[name="scopes"]')!.value = '["api:read"]';
      form.querySelector<HTMLInputElement>('[name="subjectKind"]')!.value = "USER";
      await act(async () => {
        form.dispatchEvent(new Event("submit", {
          bubbles: true,
          cancelable: true,
        }));
        await Promise.resolve();
      });
    };

    try {
      await act(async () => renderCredentials());
      await submitCredential("First issuance");
      await submitCredential("Second issuance");
      expect(pending).toHaveLength(1);
      expect(container.querySelector("fieldset")?.disabled).toBe(true);

      await act(async () => pending[0]!(issuedCredential("credential-first", "raw-admin-first-marker")));
      expect(container.textContent).toContain("raw-admin-first-marker");

      await submitCredential("Third issuance");
      expect(container.textContent).not.toContain("raw-admin-first-marker");
      await act(async () => pending[1]!(issuedCredential("credential-third", "raw-admin-third-marker")));
      expect(container.textContent).toContain("raw-admin-third-marker");

      await submitCredential("Failed issuance");
      expect(container.textContent).not.toContain("raw-admin-third-marker");
      await act(async () => pending[2]!(Response.json({
        code: "SERVICE_UNAVAILABLE",
        message: "Temporary failure",
        requestId: "request-failed-issuance",
      }, { status: 503 })));
      expect(container.textContent).not.toContain("Retry");
      expect(container.textContent).not.toMatch(/raw-admin-(?:first|second|third)-marker/u);

      await submitCredential("Authority test issuance");
      await act(async () => pending[3]!(issuedCredential("credential-authority", "raw-admin-authority-marker")));
      expect(container.textContent).toContain("raw-admin-authority-marker");
      await act(async () => renderCredentials({ ...session, capabilities: capabilities("apiCredentialRead", "oauthClientRead") }));
      expect(container.textContent).not.toContain("raw-admin-authority-marker");
      expect(container.querySelector('[name="label"]')).toBeNull();

      await act(async () => root.render(<AdminApp
        apiBaseUrl="https://example.test/api/reserbase/v1"
        mountPath="/operations"
        currentPath="/operations/oauth-clients"
        session={session}
      />));
      expect(container.textContent).not.toMatch(/raw-admin-(?:first|second|third)-marker/u);

      await act(async () => root.unmount());
      const remountedRoot = createRoot(container);
      await act(async () => remountedRoot.render(<AdminApp
        apiBaseUrl="https://example.test/api/reserbase/v1"
        mountPath="/operations"
        currentPath="/operations/credentials"
        session={session}
        initialState={{ status: "ready", data: [] }}
      />));
      expect(container.textContent).not.toMatch(/raw-admin-(?:first|second|third)-marker/u);
      await act(async () => remountedRoot.unmount());
    } finally {
      container.remove();
      vi.unstubAllGlobals();
      delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    }
  });

  test("invalidates pending work when the client and session identity change on the same route", async () => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const pending: Array<Readonly<{
      request: Request;
      resolve: (response: Response) => void;
    }>> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const request = input instanceof Request ? input : new Request(input);
      return new Promise<Response>((resolve) => pending.push({ request, resolve }));
    }));
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const cookieName = "admin-context-proof";
    const session = (
      principalId: string,
      organizationId: string,
      requestId: string,
    ) => ({
      authenticated: true,
      principalId,
      organizationId,
      locale: "en",
      timeZone: "UTC",
      requestId,
      capabilities: capabilities("apiCredentialRead", "apiCredentialManage"),
    } as const);
    const renderCredentials = (
      apiBaseUrl: string,
      csrfToken: string,
      principalId: string,
      organizationId: string,
      requestId: string,
    ) => {
      document.cookie = `${cookieName}=${csrfToken}; Path=/`;
      root.render(<AdminApp
        apiBaseUrl={apiBaseUrl}
        mountPath="/operations"
        currentPath="/operations/credentials"
        csrfToken={csrfToken}
        csrfCookieName={cookieName}
        session={session(principalId, organizationId, requestId)}
        initialState={{ status: "ready", data: { credentialId: "credential-initial" } }}
      />);
    };
    const submitCredential = async () => {
      const form = container.querySelector<HTMLFormElement>(
        'form[aria-labelledby="admin-form-apiCredential-create-title"]',
      );
      if (form === null) throw new TypeError("Credential form is missing.");
      form.querySelector<HTMLInputElement>('[name="label"]')!.value = "Late issuance";
      form.querySelector<HTMLTextAreaElement>('[name="scopes"]')!.value = '["api:read"]';
      form.querySelector<HTMLInputElement>('[name="subjectKind"]')!.value = "USER";
      await act(async () => {
        form.dispatchEvent(new Event("submit", {
          bubbles: true,
          cancelable: true,
        }));
        await Promise.resolve();
      });
    };

    try {
      await act(async () => renderCredentials(
        "https://one.example/api/reserbase/v1",
        "csrf-one",
        "principal-one",
        "organization-one",
        "request-one",
      ));
      expect(container.textContent).toContain("credential-initial");
      expect(pending).toHaveLength(0);
      const initialForm = container.querySelector<HTMLFormElement>("form")!;
      initialForm.querySelector<HTMLInputElement>('[name="label"]')!.value = "Prior tenant draft";

      await act(async () => renderCredentials(
        "https://two.example/api/reserbase/v1",
        "csrf-two",
        "principal-two",
        "organization-two",
        "request-two",
      ));
      expect(container.textContent).not.toContain("credential-initial");
      expect(container.querySelector<HTMLInputElement>('[name="label"]')?.value).toBe("");
      expect(pending).toHaveLength(1);
      expect(pending[0]!.request.method).toBe("GET");
      expect(pending[0]!.request.url).toContain("https://two.example/");

      await submitCredential();
      expect(pending).toHaveLength(2);
      expect(pending[1]!.request.method).toBe("POST");

      await act(async () => renderCredentials(
        "https://three.example/api/reserbase/v1",
        "csrf-three",
        "principal-three",
        "organization-three",
        "request-three",
      ));
      expect(pending).toHaveLength(3);
      expect(pending[2]!.request.method).toBe("GET");

      await act(async () => {
        pending[0]!.resolve(Response.json([{
          credentialId: "credential-late-query",
          label: "Late query",
        }]));
        pending[1]!.resolve(issuedCredential("credential-late-submit", "raw-admin-late-submit-marker"));
        await Promise.resolve();
      });
      expect(container.textContent).not.toContain("credential-late-query");
      expect(container.textContent).not.toContain("raw-admin-late-submit-marker");

      await act(async () => pending[2]!.resolve(Response.json([{
        credentialId: "credential-current",
        label: "Current identity",
      }])));
      expect(container.textContent).toContain("credential-current");
      expect(container.textContent).not.toContain("credential-late-query");
      expect(container.textContent).not.toContain("raw-admin-late-submit-marker");
    } finally {
      await act(async () => root.unmount());
      container.remove();
      document.cookie = `${cookieName}=; Max-Age=0; Path=/`;
      vi.unstubAllGlobals();
      delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    }
  });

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

  test("renders a one-time secret only in the ephemeral issuance state", () => {
    const page = CORE_ADMIN_PAGES.find(({ id }) => id === "credentials");
    if (page === undefined) throw new TypeError("Credentials page is missing.");
    const issued = renderToStaticMarkup(<CoreAdminPage
      page={page}
      capabilities={capabilities("apiCredentialManage")}
      state={{
        status: "one-time-secret",
        resource: {
          credentialId: "credential-one",
          label: "Automation",
        },
        secret: "raw-admin-secret-marker",
      }}
    />);
    const loading = renderToStaticMarkup(<CoreAdminPage
      page={page}
      capabilities={capabilities("apiCredentialManage")}
      state={{ status: "loading" }}
    />);
    const metadataOnly = renderToStaticMarkup(<CoreAdminPage
      page={page}
      capabilities={capabilities("apiCredentialManage")}
      state={{
        status: "ready",
        data: {
          credentialId: "credential-one",
          label: "Automation",
        },
      }}
    />);
    const remounted = renderToStaticMarkup(<AdminApp
      apiBaseUrl="https://example.test/api/reserbase/v1"
      mountPath="/operations"
      currentPath="/operations/credentials"
      session={{
        authenticated: true,
        principalId: "principal-one",
        organizationId: "organization-one",
        locale: "en",
        timeZone: "UTC",
        requestId: "request-one",
        capabilities: capabilities("apiCredentialRead"),
      }}
      initialState={{
        // @ts-expect-error The JS boundary also rejects obsolete issuance initial state.
        status: "one-time-secret",
        resource: { credentialId: "credential-one" },
        secret: "raw-admin-secret-marker",
      }}
    />);

    expect(issued).toContain("raw-admin-secret-marker");
    expect(issued).toContain("credential-one");
    for (const cleared of [loading, metadataOnly, remounted]) {
      expect(cleared).not.toContain("raw-admin-secret-marker");
    }
  });
});

test.each([
  { page: "bookings", granted: "bookingManage", operation: undefined, requests: 1 },
  { page: "approvals", granted: "bookingApprove", operation: "booking.approve", requests: 0 },
  { page: "assignments", granted: "bookingAssign", operation: "booking.assign", requests: 0 },
])("uses the booking list permission for $page automatic requests", async ({ page, granted, operation, requests }) => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const fetch = vi.fn(async (_request: Request) => Response.json({ items: [], nextCursor: null }));
  vi.stubGlobal("fetch", fetch);
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => root.render(<AdminApp
      apiBaseUrl="https://example.test/api/reserbase/v1"
      mountPath="/operations"
      currentPath={`/operations/${page}`}
      availableOperations={["booking.list", "booking.approve", "booking.assign"]}
      session={{
        authenticated: true,
        organizationId: "sample-library",
        locale: "en",
        timeZone: "UTC",
        requestId: "request",
        capabilities: capabilities(granted),
      }}
    />));

    expect(container.querySelector("nav [aria-current='page']")?.getAttribute("href"))
      .toBe(`/operations/${page}`);
    expect(fetch).toHaveBeenCalledTimes(requests);
    if (operation !== undefined) {
      expect(container.querySelector("nav a[href='/operations/bookings']")).toBeNull();
      const form = container.querySelector<HTMLFormElement>(
        `form[aria-labelledby="admin-form-${operation.replace(".", "-")}-title"]`,
      )!;
      const requirementId = "sample-requirement";
      const resourceSelections = [{ requirementId, targetKind: "RESOURCE", targetId: "sample-room" }];
      form.querySelector<HTMLInputElement>('[name="bookingId"]')!.value = "sample-booking";
      form.querySelector<HTMLInputElement>('[name="requirementId"]')!.value = requirementId;
      form.querySelector<HTMLTextAreaElement>('[name="resourceSelections"]')!.value = JSON.stringify(resourceSelections);
      await act(async () => {
        form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
      expect(fetch).toHaveBeenCalledOnce();
      const [[request]] = fetch.mock.calls;
      expect(request.method).toBe("POST");
      expect(new URL(request.url).pathname).toBe(`/api/reserbase/v1/bookings/sample-booking/${operation.split(".")[1]}`);
      await expect(request.json()).resolves.toEqual({ requirementId, resourceSelections });
    }
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    globalThis.IS_REACT_ACT_ENVIRONMENT = false;
  }
});

test.each(["focus", "pageshow"])("discards administration data on session replacement at %s", async (resumeEvent) => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const issuedSecret = "raw-admin-session-history-marker";
  const fetch = vi.fn(async (request: Request) => request.method === "POST"
    ? issuedCredential("credential-history", issuedSecret)
    : Response.json({ marker: "current-credentials" }));
  vi.stubGlobal("fetch", fetch);
  const container = document.createElement("div");
  const root = createRoot(container);
  const cookieName = "admin-test-proof";
  const setProof = (value: string) => { document.cookie = `${cookieName}=${value}; Path=/`; };
  const historyEvent = (name: string) => Object.assign(new Event(name), { persisted: true });

  try {
    setProof("first");
    await act(async () => root.render(<AdminApp
      apiBaseUrl="https://example.test/api/reserbase/v1"
      mountPath="/operations"
      currentPath="/operations/credentials"
      csrfToken="first"
      csrfCookieName={cookieName}
      initialState={{ status: "ready", data: { marker: "initial-credentials" } }}
      session={{
        authenticated: true,
        organizationId: "sample-library",
        locale: "en",
        timeZone: "UTC",
        requestId: "request",
        capabilities: capabilities("apiCredentialRead", "apiCredentialManage"),
      }}
    />));
    expect(container.textContent).toContain("initial-credentials");
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(fetch).not.toHaveBeenCalled();

    const label = () => container.querySelector<HTMLInputElement>('input[name="label"]');
    label()!.value = "Previous draft";
    await act(async () => window.dispatchEvent(historyEvent("pagehide")));
    expect(container.textContent).toBe("");
    await act(async () => window.dispatchEvent(historyEvent("pageshow")));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("current-credentials");
    expect(container.textContent).not.toContain("initial-credentials");
    expect(label()?.value).toBe("");

    const issueForm = label()!.form!;
    label()!.value = "New credential";
    issueForm.querySelector<HTMLTextAreaElement>('[name="scopes"]')!.value = '["api:read"]';
    issueForm.querySelector<HTMLInputElement>('[name="subjectKind"]')!.value = "USER";
    await act(async () => issueForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(container.textContent).toContain(issuedSecret);
    label()!.value = "Unsubmitted draft";

    if (resumeEvent === "pageshow") {
      await act(async () => {
        window.dispatchEvent(historyEvent("pagehide"));
        expect(container.textContent).toBe("");
        expect(label()).toBeNull();
      });
    }
    setProof("replacement");
    await act(async () => window.dispatchEvent(historyEvent(resumeEvent)));
    expect(container.textContent).toContain("Your browser session changed.");
    expect(container.textContent).not.toContain("current-credentials");
    expect(container.textContent).not.toContain(issuedSecret);
    expect(label()).toBeNull();
    expect(fetch.mock.calls.map(([request]) => request.method)).toEqual(["GET", "POST"]);
  } finally {
    await act(async () => root.unmount());
    document.cookie = `${cookieName}=; Max-Age=0; Path=/`;
    vi.unstubAllGlobals();
    globalThis.IS_REACT_ACT_ENVIRONMENT = false;
  }
});

test.each(["before request", "during response body", "never"])("protects vehicle administration results when the session changes %s", async (when) => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const cookieName = "admin-vehicle-proof";
  const setProof = (value: string) => { document.cookie = `${cookieName}=${value}; Path=/`; };
  const path = "/extensions/auto-service/vehicles";
  const capability = "extensionVehicleManage";
  const container = document.createElement("div");
  const root = createRoot(container);
  const body = Promise.withResolvers<object>();
  const response = Response.json({});
  const readBody = vi.spyOn(response, "json").mockReturnValue(body.promise);
  const fetch = vi.fn(async () => response);
  vi.stubGlobal("fetch", fetch);
  try {
    setProof("first");
    await act(async () => root.render(<AdminApp
      apiBaseUrl="/api/reserbase/v1"
      mountPath="/operations"
      currentPath={`/operations${path}`}
      csrfToken="first"
      csrfCookieName={cookieName}
      extensionPages={[{
        id: "extension.auto-service.vehicles",
        extensionName: "auto-service",
        name: "vehicles",
        label: "Vehicles",
        path,
        capability,
        render: VehiclePage,
      }]}
      session={{
        authenticated: true,
        organizationId: "sample-library",
        locale: "en",
        timeZone: "UTC",
        requestId: "request",
        capabilities: { [capability]: true },
      }}
    />));
    const form = container.querySelector<HTMLFormElement>("form")!;
    form.querySelector<HTMLInputElement>('input[name="vehicleId"]')!.value = "sample-vehicle";
    if (when === "before request") setProof("replacement");
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    if (when !== "before request") {
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(readBody).toHaveBeenCalledTimes(1);
      if (when === "during response body") setProof("replacement");
      await act(async () => body.resolve({
        vehicleId: "sample-vehicle", category: "CAR", manufacturer: "Example Motors", model: null,
      }));
    } else {
      expect(fetch).not.toHaveBeenCalled();
    }
    if (when === "never") {
      expect(container.textContent).toContain("sample-vehicle · CAR · Example Motors");
    } else {
      expect(container.textContent).toContain("Your browser session changed.");
      expect(container.textContent).not.toContain("Example Motors");
      expect(container.querySelector("form")).toBeNull();
    }
  } finally {
    await act(async () => root.unmount());
    document.cookie = `${cookieName}=; Max-Age=0; Path=/`;
    vi.unstubAllGlobals();
    globalThis.IS_REACT_ACT_ENVIRONMENT = false;
  }
});

test("checks the mounted session before returning a decoded client result to extensions", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const cookieName = "admin-client-proof";
  const setProof = (value: string) => { document.cookie = `${cookieName}=${value}; Path=/`; };
  const container = document.createElement("div");
  const root = createRoot(container);
  const body = Promise.withResolvers<unknown>();
  const response = Response.json({});
  const readBody = vi.spyOn(response, "json").mockReturnValue(body.promise);
  vi.stubGlobal("fetch", vi.fn(async () => response));
  let client: ReturnType<typeof createAdminPublicClient> | undefined;
  try {
    setProof("first");
    await act(async () => root.render(<AdminApp
      apiBaseUrl="/api/reserbase/v1"
      mountPath="/operations"
      currentPath="/operations/extensions/fixture/lookup"
      csrfToken="first"
      csrfCookieName={cookieName}
      extensionPages={[{
        id: "extension.fixture.lookup",
        extensionName: "fixture",
        name: "lookup",
        label: "Lookup",
        path: "/extensions/fixture/lookup",
        capability: "fixtureRead",
        render(input) {
          client = input.client;
          return null;
        },
      }]}
      session={{
        authenticated: true,
        organizationId: "sample-library",
        locale: "en",
        timeZone: "UTC",
        requestId: "request",
        capabilities: { fixtureRead: true },
      }}
    />));

    const result = client!.query("booking.list").catch((error: unknown) => error);
    await act(async () => {});
    expect(readBody).toHaveBeenCalledOnce();
    setProof("replacement");
    await act(async () => body.resolve({ items: [], nextCursor: null }));

    expect(await result).toMatchObject({ name: "AbortError" });
    expect(container.textContent).toContain("Your browser session changed.");
  } finally {
    await act(async () => root.unmount());
    document.cookie = `${cookieName}=; Max-Age=0; Path=/`;
    vi.unstubAllGlobals();
    globalThis.IS_REACT_ACT_ENVIRONMENT = false;
  }
});

test.each([
  {
    page: "organization",
    operationId: "organization.update",
    granted: ["organizationRead", "organizationManage"],
    fields: { displayName: "Sample library" },
    body: { displayName: "Sample library" },
  },
  {
    page: "scopes",
    operationId: "scope.create",
    granted: ["scopeRead", "scopeManage"],
    fields: { scopeNodeId: "sample-room", parentScopeNodeId: "", kind: "LOCATION", displayName: "Sample room", state: "ACTIVE" },
    body: { scopeNodeId: "sample-room", parentScopeNodeId: null, kind: "LOCATION", displayName: "Sample room", state: "ACTIVE" },
  },
  {
    page: "signing-keys",
    operationId: "signingKey.rotate",
    granted: ["signingKeyRead", "signingKeyManage"],
    fields: { overlapSeconds: "600" },
    body: { overlapSeconds: 600 },
  },
])("serializes the $page controls with public request fields", async ({ page, operationId, granted, fields, body }) => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const fetch = vi.fn(async (request: Request) => {
    const route = CORE_ROUTES.find((entry) => entry.operationId === operationId)!;
    expect(request.method).toBe(route.method);
    expect(await readJsonObject(request, route.bodyKeys, route.bodyRequired)).toEqual(body);
    return Response.json({ accepted: true });
  });
  vi.stubGlobal("fetch", fetch);
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<AdminApp
      apiBaseUrl="https://example.test/api/reserbase/v1"
      mountPath="/operations"
      currentPath={`/operations/${page}`}
      session={{
        authenticated: true,
        organizationId: "sample-library",
        locale: "fr",
        timeZone: "UTC",
        requestId: "request",
        capabilities: capabilities(...granted),
      }}
      initialState={{ status: "ready" }}
    />));
    expect(container.querySelector("main")?.lang).toBe("fr");
    const form = container.querySelector("form")!;
    const inputs = Array.from(form.querySelectorAll("input"));
    expect(inputs.map(({ name }) => name).sort()).toEqual(Object.keys(fields).sort());
    for (const input of inputs) input.value = fields[input.name as keyof typeof fields]!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("accepted");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    globalThis.IS_REACT_ACT_ENVIRONMENT = false;
  }
});

test("pages through available lists and validates JSON without a request", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const requests: Request[] = [];
  vi.stubGlobal("fetch", vi.fn(async (request: Request) => {
    requests.push(request);
    return new URL(request.url).searchParams.has("cursor")
      ? Response.json({ items: ["older-resource"], nextCursor: null })
      : Response.json({ items: ["newer-resource"], nextCursor: "opaque+cursor" });
  }));
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<AdminApp
      apiBaseUrl="https://example.test/custom-api"
      mountPath="/operations"
      currentPath="/operations/resources"
      csrfToken="token"
      csrfHeaderName="x-host-csrf"
      availableOperations={["resource.list", "resource.create"]}
      session={{
        authenticated: true,
        organizationId: "sample-library",
        locale: "en",
        timeZone: "UTC",
        requestId: "request",
        capabilities: capabilities("catalogRead", "catalogManage", "sessionRead", "sessionManage"),
      }}
    />));
    expect(container.querySelector('nav a[href="/operations/sessions"]')).toBeNull();
    expect(container.textContent).toContain("newer-resource");
    expect(requests[0]?.headers.get("x-host-csrf")).toBe("token");

    async function click(label: string) {
      const button = Array.from(container.querySelectorAll("button")).find(({ textContent }) => textContent === label)!;
      await act(async () => button.click());
    }
    await click("Next page");
    expect(new URL(requests[1]!.url).searchParams.get("cursor")).toBe("opaque+cursor");
    expect(container.textContent).toContain("older-resource");
    await click("Previous page");
    expect(new URL(requests[2]!.url).searchParams.has("cursor")).toBe(false);

    const form = container.querySelector("form")!;
    for (const field of form.querySelectorAll<HTMLInputElement>("input")) field.value = "sample";
    const json = form.querySelector("textarea")!;
    json.value = "{";
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(json.validationMessage).toBe("Enter valid JSON.");
    expect(document.activeElement).toBe(json);
    expect(requests).toHaveLength(3);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    globalThis.IS_REACT_ACT_ENVIRONMENT = false;
  }
});

test("retries an interrupted administration mutation with the same key", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const requests: Request[] = [];
  vi.stubGlobal("fetch", vi.fn(async (request: Request) => {
    requests.push(request);
    if (requests.length === 1) throw new TypeError("Connection closed");
    return Response.json({ displayName: "Verified Library" });
  }));
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<AdminApp
      apiBaseUrl="https://example.test/custom-api"
      mountPath="/operations"
      currentPath="/operations/organization"
      session={{
        authenticated: true,
        organizationId: "sample-library",
        locale: "en",
        timeZone: "UTC",
        requestId: "request",
        capabilities: capabilities("organizationRead", "organizationManage"),
      }}
      initialState={{ status: "ready" }}
    />));
    const form = container.querySelector("form")!;
    form.querySelector<HTMLInputElement>('[name="displayName"]')!.value = "Verified Library";
    await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    const retry = Array.from(container.querySelectorAll("button")).find(({ textContent }) => textContent === "Retry");
    expect(retry).toBeDefined();
    await act(async () => retry!.click());
    expect(container.textContent).toContain("Verified Library");
    expect(requests[0]?.headers.get("idempotency-key")).toBeTruthy();
    expect(requests[0]?.headers.get("idempotency-key")).toBe(requests[1]?.headers.get("idempotency-key"));
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    globalThis.IS_REACT_ACT_ENVIRONMENT = false;
  }
});
