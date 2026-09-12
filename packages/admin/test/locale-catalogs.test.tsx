import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";

import {
  ADMIN_CATALOGS,
  ADMIN_CATALOG_LOCALES,
  AdminApp,
  createAdminTranslator,
  type AdminMessageKey,
} from "../src/index.js";

const titles = Object.freeze({
  en: "Reserbase administration",
  ko: "Reserbase 관리",
  ja: "Reserbase 管理",
  de: "Reserbase-Verwaltung",
  fr: "Administration Reserbase",
});

function session(locale: string) {
  return Object.freeze({
    authenticated: true,
    principalId: "principal-one",
    organizationId: "organization-one",
    locale,
    timeZone: "UTC",
    requestId: "request-locale",
    capabilities: Object.freeze({
      organizationRead: true,
      organizationManage: true,
    }),
  });
}

describe("administration locale catalogs", () => {
  test("ships the same complete key set in all five locales", () => {
    expect(ADMIN_CATALOG_LOCALES).toEqual(["en", "ko", "ja", "de", "fr"]);
    const englishKeys = Object.keys(ADMIN_CATALOGS.en).sort();
    expect(englishKeys.length).toBeGreaterThan(30);
    for (const locale of ADMIN_CATALOG_LOCALES) {
      expect(Object.keys(ADMIN_CATALOGS[locale]).sort()).toEqual(englishKeys);
      expect(Object.values(ADMIN_CATALOGS[locale]).every((value) => (
        typeof value === "string" && value.length > 0
      ))).toBe(true);
    }
  });

  test("resolves user full locale, user language, organization default, then English", () => {
    expect(createAdminTranslator({
      userLocale: "fr-CA",
      organizationDefaultLocale: "ko-KR",
    }).translate("admin.title")).toBe(titles.fr);
    expect(createAdminTranslator({
      userLocale: "de-AT",
      organizationDefaultLocale: "fr-FR",
    }).translate("admin.title")).toBe(titles.de);
    expect(createAdminTranslator({
      userLocale: "es-MX",
      organizationDefaultLocale: "ko-KR",
    }).translate("admin.title")).toBe(titles.ko);
    expect(createAdminTranslator({
      userLocale: "es-MX",
      organizationDefaultLocale: "pt-BR",
    }).translate("admin.title")).toBe(titles.en);
  });

  test("accepts bounded host overrides and added locales without weakening fallback", () => {
    const overrides = {
      "fr-CA": { "admin.title": "Administration Reserbase Canada" },
      es: { "admin.title": "Administración Reserbase" },
    } as const;
    expect(createAdminTranslator({
      userLocale: "fr-CA",
      organizationDefaultLocale: "de",
      overrides,
    }).translate("admin.title")).toBe("Administration Reserbase Canada");
    expect(createAdminTranslator({
      userLocale: "es-MX",
      organizationDefaultLocale: "de",
      overrides,
    }).translate("admin.title")).toBe("Administración Reserbase");
    expect(createAdminTranslator({
      userLocale: "es-MX",
      organizationDefaultLocale: "de",
      overrides,
    }).translate("page.organization.label")).toBe(
      ADMIN_CATALOGS.de["page.organization.label"],
    );
  });

  test("validates interpolation fields and never recursively interprets display values", () => {
    const translator = createAdminTranslator({ userLocale: "en" });
    expect(translator.translate("admin.context", {
      locale: "{timeZone}",
      timeZone: "<script>alert(1)</script>",
    })).toBe("Locale: {timeZone}; timezone: <script>alert(1)</script>");
    expect(() => translator.translate("admin.context", { locale: "en" }))
      .toThrowError(new TypeError("Catalog interpolation values are invalid."));
    expect(() => translator.translate("admin.title", { extra: "value" }))
      .toThrowError(new TypeError("Catalog interpolation values are invalid."));
    expect(() => createAdminTranslator({
      overrides: { en: { "admin.context": "Locale only: {locale}" } },
    })).toThrowError(new TypeError("Catalog override placeholders are invalid."));
    expect(() => translator.translate("missing.key" as AdminMessageKey))
      .toThrowError(new TypeError("English administration catalog key is missing."));
  });

  test.each(ADMIN_CATALOG_LOCALES)(
    "renders localized navigation in %s without changing stable error codes",
    (locale) => {
      const html = renderToStaticMarkup(<AdminApp
        apiBaseUrl="https://example.test/api/reserbase/v1"
        mountPath="/operations"
        currentPath="/operations/organization"
        session={{ ...session(locale), timeZone: "<script>alert(1)</script>" }}
        initialState={{
          status: "error",
          code: "INVENTORY_CAPACITY_CONFLICT",
          requestId: "request-locale",
          retryable: false,
        }}
      />);

      expect(html).toContain(titles[locale]);
      expect(html).toContain(ADMIN_CATALOGS[locale]["page.organization.label"]);
      expect(html).toContain(ADMIN_CATALOGS[locale]["field.displayName"]);
      expect(html).toContain("INVENTORY_CAPACITY_CONFLICT");
      expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
      expect(html).not.toContain("<script>alert(1)</script>");
    },
  );

  test("uses the organization locale before English when the user locale is unsupported", () => {
    const html = renderToStaticMarkup(<AdminApp
      apiBaseUrl="https://example.test/api/reserbase/v1"
      mountPath="/operations"
      currentPath="/operations/organization"
      session={session("es-MX")}
      organizationDefaultLocale="ja-JP"
      initialState={{ status: "ready" }}
    />);

    expect(html).toContain(titles.ja);
    expect(html).toContain(ADMIN_CATALOGS.ja["page.organization.label"]);
  });
});
