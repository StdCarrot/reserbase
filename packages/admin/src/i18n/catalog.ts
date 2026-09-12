import { ENGLISH_ADMIN_CATALOG } from "./en.js";

export type AdminMessageKey = keyof typeof ENGLISH_ADMIN_CATALOG;
export type AdminCatalog = Readonly<Record<AdminMessageKey, string>>;
export type AdminCatalogOverride = Readonly<Partial<Record<AdminMessageKey, string>>>;
export type AdminCatalogOverrides = Readonly<Record<
  string,
  AdminCatalogOverride | undefined
>>;

export interface AdminTranslator {
  readonly locale: string;
  translate(
    key: AdminMessageKey,
    values?: Readonly<Record<string, string | number | boolean>>,
  ): string;
}

export const ADMIN_MESSAGE_KEYS = Object.freeze(
  Object.keys(ENGLISH_ADMIN_CATALOG) as AdminMessageKey[],
);
