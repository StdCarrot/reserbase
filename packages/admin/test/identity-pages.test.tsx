import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";

import {
  AdminApp,
  IDENTITY_ADMIN_PAGES,
} from "../src/index.js";

describe("identity administration pages", () => {
  test("binds each page to generated SDK operations and capability gates", () => {
    expect(IDENTITY_ADMIN_PAGES.map((page) => ({
      id: page.id,
      query: page.queryOperation,
      mutation: page.form?.operationId ?? page.pathForm?.operationId,
    }))).toEqual([
      { id: "users", query: "user.list", mutation: "user.create" },
      {
        id: "sessions",
        query: "authSession.list",
        mutation: "authSession.revoke",
      },
      {
        id: "credentials",
        query: "apiCredential.list",
        mutation: "apiCredential.create",
      },
      {
        id: "oauth-clients",
        query: "oauthClient.list",
        mutation: "oauthClient.create",
      },
      {
        id: "signing-keys",
        query: "signingKey.list",
        mutation: "signingKey.rotate",
      },
      { id: "multi-factor", query: undefined, mutation: "multiFactor.reset" },
    ]);
  });

  test("renders management controls only with the matching manage capability", () => {
    const baseSession = {
      authenticated: true,
      principalId: "system-admin",
      locale: "en",
      timeZone: "UTC",
      requestId: "identity-page-request",
    } as const;
    const readOnly = renderToStaticMarkup(<AdminApp
      apiBaseUrl="https://example.test/api/reserbase/v1"
      mountPath="/operations"
      currentPath="/operations/sessions"
      session={{
        ...baseSession,
        capabilities: { sessionRead: true },
      }}
      initialState={{ status: "ready", data: { items: [] } }}
    />);
    expect(readOnly).toContain("Sessions");
    expect(readOnly).not.toContain('name="sessionId"');

    const manager = renderToStaticMarkup(<AdminApp
      apiBaseUrl="https://example.test/api/reserbase/v1"
      mountPath="/operations"
      currentPath="/operations/sessions"
      session={{
        ...baseSession,
        capabilities: { sessionRead: true, sessionManage: true },
      }}
      initialState={{ status: "ready", data: { items: [] } }}
    />);
    expect(manager).toContain('name="sessionId"');
    expect(manager).toContain("Revoke session");
  });
});
