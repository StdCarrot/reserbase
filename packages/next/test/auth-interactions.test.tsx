import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";

import {
  AuthInteractionPage,
  createNextAuthInteractionRenderer,
} from "../src/index.js";

const baseView = {
  action: "/api/reserbase/auth/interactions/sign-in",
  csrfToken: "csrf-token-marker",
  externalProviders: [{
    id: "corporate",
    label: "Corporate identity",
    href: "/api/reserbase/auth/external/corporate",
  }],
  kind: "SIGN_IN" as const,
  returnTo: "/admin/reserbase",
  title: "Sign in",
};

describe("Next.js authentication interaction renderer", () => {
  test("renders a password form with CSRF, return path, and external providers", () => {
    const markup = renderToStaticMarkup(
      <AuthInteractionPage view={baseView} />,
    );
    expect(markup).toContain('name="csrfToken"');
    expect(markup).toContain('value="csrf-token-marker"');
    expect(markup).toContain('name="returnTo"');
    expect(markup).toContain('type="password"');
    expect(markup).toContain("Corporate identity");
    expect(markup).not.toContain("totp-secret-marker");
  });

  test("renders TOTP material only in its one-time enrollment view", () => {
    const markup = renderToStaticMarkup(<AuthInteractionPage view={{
      ...baseView,
      action: "/api/reserbase/auth/interactions/totp",
      externalProviders: [],
      kind: "TOTP_ENROLLMENT",
      title: "Set up an authenticator",
      enrollment: {
        secret: "totp-secret-marker",
        uri: "otpauth://totp/booking.example.test",
      },
    }} />);
    expect(markup).toContain("totp-secret-marker");
    expect(markup).toContain('name="intent"');
    expect(markup).toContain('value="confirm"');
    expect(markup).toContain('autoComplete="one-time-code"');
  });

  test("returns a complete host-replaceable HTML response", async () => {
    const renderer = createNextAuthInteractionRenderer();
    const response = await renderer.render(baseView);
    expect(response.headers.get("content-type"))
      .toBe("text/html; charset=utf-8");
    const html = await response.text();
    expect(html.startsWith("<!doctype html><html")).toBe(true);
    expect(html).toContain('data-reserbase-auth-interaction="SIGN_IN"');
  });

  test("escapes host-provided display text and attributes", async () => {
    const renderer = createNextAuthInteractionRenderer();
    const response = await renderer.render({
      ...baseView,
      action: "/sign-in?next=%22%3E%3Cscript%3E",
      externalProviders: [{
        id: "unsafe",
        label: "<script>provider()</script>",
        href: "/external?label=%22%3E%3Cscript%3E",
      }],
      title: "\"><script>title()</script>",
    });
    const html = await response.text();

    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;title()&lt;/script&gt;");
    expect(html).toContain("&lt;script&gt;provider()&lt;/script&gt;");
    expect(html).toContain("action=\"/sign-in?next=%22%3E%3Cscript%3E\"");
  });
});
