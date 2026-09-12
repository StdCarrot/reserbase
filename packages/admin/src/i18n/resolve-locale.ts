import type {
  AdminCatalog,
  AdminCatalogOverride,
  AdminCatalogOverrides,
  AdminMessageKey,
  AdminTranslator,
} from "./catalog.js";
import { ADMIN_MESSAGE_KEYS } from "./catalog.js";
import { GERMAN_ADMIN_CATALOG } from "./de.js";
import { ENGLISH_ADMIN_CATALOG } from "./en.js";
import { FRENCH_ADMIN_CATALOG } from "./fr.js";
import { JAPANESE_ADMIN_CATALOG } from "./ja.js";
import { KOREAN_ADMIN_CATALOG } from "./ko.js";

export const ADMIN_CATALOG_LOCALES = Object.freeze([
  "en",
  "ko",
  "ja",
  "de",
  "fr",
] as const);

export type BundledAdminLocale = typeof ADMIN_CATALOG_LOCALES[number];

export const ADMIN_CATALOGS: Readonly<Record<BundledAdminLocale, AdminCatalog>> =
  Object.freeze({
    en: ENGLISH_ADMIN_CATALOG,
    ko: KOREAN_ADMIN_CATALOG,
    ja: JAPANESE_ADMIN_CATALOG,
    de: GERMAN_ADMIN_CATALOG,
    fr: FRENCH_ADMIN_CATALOG,
  });

const MESSAGE_KEY_SET = new Set<string>(ADMIN_MESSAGE_KEYS);
const PLACEHOLDER = /\{([A-Za-z][A-Za-z0-9]*)\}/g;
const MAX_OVERRIDE_LOCALES = 64;
const MAX_MESSAGE_LENGTH = 4_096;

function invalidCatalog(): never {
  throw new TypeError("Administration locale catalog is invalid.");
}

function plainDataRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  return Reflect.ownKeys(value).every((key) => {
    if (typeof key !== "string") return false;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor !== undefined && "value" in descriptor;
  });
}

function placeholderNames(message: string) {
  const names = [...message.matchAll(PLACEHOLDER)].map((match) => match[1]!);
  const remainder = message.replaceAll(PLACEHOLDER, "");
  if (remainder.includes("{") || remainder.includes("}")) invalidCatalog();
  return Object.freeze([...new Set(names)].sort());
}

function sameStrings(left: readonly string[], right: readonly string[]) {
  return left.length === right.length
    && left.every((value, index) => value === right[index]);
}

function validateMessage(value: unknown) {
  if (
    typeof value !== "string"
    || value.length === 0
    || Array.from(value).length > MAX_MESSAGE_LENGTH
  ) {
    invalidCatalog();
  }
  placeholderNames(value);
  return value;
}

function validateBundledCatalogs() {
  const expectedKeys = [...ADMIN_MESSAGE_KEYS].sort();
  for (const locale of ADMIN_CATALOG_LOCALES) {
    const catalog = ADMIN_CATALOGS[locale];
    if (!sameStrings(Object.keys(catalog).sort(), expectedKeys)) invalidCatalog();
    for (const key of ADMIN_MESSAGE_KEYS) {
      const message = validateMessage(catalog[key]);
      if (!sameStrings(
        placeholderNames(message),
        placeholderNames(ENGLISH_ADMIN_CATALOG[key]),
      )) {
        invalidCatalog();
      }
    }
  }
}

validateBundledCatalogs();

function canonicalLocale(value: string) {
  let locale: string;
  try {
    [locale] = Intl.getCanonicalLocales(value);
  } catch {
    throw new TypeError("Administration locale identifier is invalid.");
  }
  if (locale === undefined) {
    throw new TypeError("Administration locale identifier is invalid.");
  }
  return locale.toLowerCase();
}

function localeCandidates(value: string | undefined) {
  if (value === undefined || value.trim().length === 0) return [];
  let canonical: string;
  try {
    canonical = canonicalLocale(value);
  } catch {
    return [];
  }
  const language = canonical.split("-", 1)[0]!;
  return canonical === language ? [canonical] : [canonical, language];
}

function snapshotOverrides(
  supplied: AdminCatalogOverrides | undefined,
) {
  if (supplied === undefined) {
    return Object.freeze({}) as Readonly<Record<string, AdminCatalogOverride>>;
  }
  if (!plainDataRecord(supplied)) invalidCatalog();
  const entries = Object.entries(supplied);
  if (entries.length > MAX_OVERRIDE_LOCALES) invalidCatalog();
  const result: Record<string, AdminCatalogOverride> = {};
  for (const [suppliedLocale, suppliedCatalog] of entries) {
    const locale = canonicalLocale(suppliedLocale);
    if (Object.hasOwn(result, locale) || !plainDataRecord(suppliedCatalog)) {
      invalidCatalog();
    }
    const catalog: Partial<Record<AdminMessageKey, string>> = {};
    for (const [key, value] of Object.entries(suppliedCatalog)) {
      if (!MESSAGE_KEY_SET.has(key)) invalidCatalog();
      const messageKey = key as AdminMessageKey;
      const message = validateMessage(value);
      if (!sameStrings(
        placeholderNames(message),
        placeholderNames(ENGLISH_ADMIN_CATALOG[messageKey]),
      )) {
        throw new TypeError("Catalog override placeholders are invalid.");
      }
      catalog[messageKey] = message;
    }
    result[locale] = Object.freeze(catalog);
  }
  return Object.freeze(result);
}

function interpolationValues(
  expected: readonly string[],
  supplied: Readonly<Record<string, string | number | boolean>> | undefined,
) {
  if (supplied === undefined) {
    if (expected.length > 0) {
      throw new TypeError("Catalog interpolation values are invalid.");
    }
    return Object.freeze({}) as Readonly<Record<string, string | number | boolean>>;
  }
  if (!plainDataRecord(supplied)) {
    throw new TypeError("Catalog interpolation values are invalid.");
  }
  const keys = Object.keys(supplied).sort();
  if (!sameStrings(keys, expected)) {
    throw new TypeError("Catalog interpolation values are invalid.");
  }
  const values: Record<string, string | number | boolean> = {};
  for (const key of keys) {
    const value = supplied[key];
    if (
      typeof value !== "string"
      && typeof value !== "boolean"
      && (typeof value !== "number" || !Number.isFinite(value))
    ) {
      throw new TypeError("Catalog interpolation values are invalid.");
    }
    values[key] = value;
  }
  return Object.freeze(values);
}

export function createAdminTranslator(config: Readonly<{
  userLocale?: string;
  organizationDefaultLocale?: string;
  overrides?: AdminCatalogOverrides;
}> = {}): AdminTranslator {
  if (
    !plainDataRecord(config)
    || Reflect.ownKeys(config).some((key) => (
      typeof key !== "string"
      || ![
        "userLocale",
        "organizationDefaultLocale",
        "overrides",
      ].includes(key)
    ))
    || (config.userLocale !== undefined && typeof config.userLocale !== "string")
    || (
      config.organizationDefaultLocale !== undefined
      && typeof config.organizationDefaultLocale !== "string"
    )
  ) {
    invalidCatalog();
  }
  const overrides = snapshotOverrides(config.overrides);
  const candidates = Object.freeze([...new Set([
    ...localeCandidates(config.userLocale),
    ...localeCandidates(config.organizationDefaultLocale),
    "en",
  ])]);
  const resolvedLocale = candidates.find((locale) => (
    Object.hasOwn(overrides, locale) || Object.hasOwn(ADMIN_CATALOGS, locale)
  )) ?? "en";

  return Object.freeze<AdminTranslator>({
    locale: resolvedLocale,
    translate(key, suppliedValues) {
      if (!Object.hasOwn(ENGLISH_ADMIN_CATALOG, key)) {
        throw new TypeError("English administration catalog key is missing.");
      }
      let message: string | undefined;
      for (const locale of candidates) {
        const override = overrides[locale]?.[key];
        const bundled = Object.hasOwn(ADMIN_CATALOGS, locale)
          ? ADMIN_CATALOGS[locale as BundledAdminLocale][key]
          : undefined;
        message = override ?? bundled;
        if (message !== undefined) break;
      }
      message ??= ENGLISH_ADMIN_CATALOG[key];
      const expected = placeholderNames(message);
      const values = interpolationValues(expected, suppliedValues);
      return message.replaceAll(PLACEHOLDER, (_placeholder, name: string) => (
        String(values[name])
      ));
    },
  });
}

export const ENGLISH_ADMIN_TRANSLATOR = createAdminTranslator({
  userLocale: "en",
});
