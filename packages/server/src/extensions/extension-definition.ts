import { isProxy } from "node:util/types";
import { extensionPathSegments, routeTemplatesConflict } from "./extension-route-path.js";

const EXTENSION_KEYS = new Set([
  "name",
  "permissions",
  "routes",
  "schemas",
  "entities",
  "migrations",
  "preCommitValidators",
  "postCommitEffects",
  "administrationNavigation",
  "healthIndicators",
]);
const RESERVED_EXTENSION_NAMES = new Set(["core", "reserbase"]);
const SEGMENT_PATTERN = /^[a-z](?:[a-z0-9]|-(?=[a-z0-9])){0,63}$/;
const ROUTE_NAME_PATTERN = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/;
const SCHEMA_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9.-]{0,127}$/;
const EVENT_TYPE_PATTERN = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/;
const PATH_BASE = new URL("https://reserbase.invalid/");
const ENCODED_SEPARATOR = /%(?:2f|5c)/i;
const INVALID_PERCENT_ESCAPE = /%(?![0-9a-f]{2})/i;
const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const MAX_VALIDATOR_TIMEOUT_MILLISECONDS = 5_000;
const MAX_REGISTRATIONS = 256;
const MAX_JSON_DEPTH = 16;
const MAX_JSON_NODES = 4_096;
const MAX_JSON_STRING_LENGTH = 16_384;
const definedExtensions = new WeakSet<object>();

export type ExtensionRouteMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type ExtensionJson =
  | null
  | boolean
  | number
  | string
  | readonly ExtensionJson[]
  | Readonly<{ [key: string]: ExtensionJson }>;

export interface ReserbaseExtensionInput {
  readonly name: string;
  readonly permissions?: readonly Readonly<{
    name: string;
    description: string;
  }>[];
  readonly routes?: readonly Readonly<{
    name: string;
    path: string;
    method: ExtensionRouteMethod;
    permission: string;
    openApi: Readonly<Record<string, unknown>>;
  }>[];
  readonly schemas?: readonly Readonly<{
    name: string;
    schema: Readonly<Record<string, unknown>>;
  }>[];
  readonly entities?: readonly Readonly<{
    name: string;
    declaration: unknown;
  }>[];
  readonly migrations?: readonly Readonly<{
    name: string;
    declaration: unknown;
  }>[];
  readonly preCommitValidators?: readonly Readonly<{
    name: string;
    timeoutMilliseconds: number;
    validate: (value: unknown, signal: AbortSignal) => void | Promise<void>;
  }>[];
  readonly postCommitEffects?: readonly Readonly<{
    name: string;
    eventTypes: readonly string[];
  }>[];
  readonly administrationNavigation?: readonly Readonly<{
    name: string;
    label: string;
    path: string;
    permission: string;
  }>[];
  readonly healthIndicators?: readonly Readonly<{
    name: string;
    critical: boolean;
  }>[];
}

export interface ReserbaseExtension {
  readonly name: string;
  readonly permissions: readonly Readonly<{
    name: string;
    description: string;
    permissionId: string;
  }>[];
  readonly routes: readonly Readonly<{
    name: string;
    path: string;
    method: ExtensionRouteMethod;
    operationId: string;
    permissionId: string;
    openApi: Readonly<Record<string, ExtensionJson>>;
  }>[];
  readonly schemas: readonly Readonly<{
    name: string;
    schemaName: string;
    schema: Readonly<Record<string, ExtensionJson>>;
  }>[];
  readonly entities: readonly Readonly<{
    name: string;
    declaration: unknown;
  }>[];
  readonly migrations: readonly Readonly<{
    name: string;
    declaration: unknown;
  }>[];
  readonly preCommitValidators: readonly Readonly<{
    name: string;
    timeoutMilliseconds: number;
    validate: (value: unknown, signal: AbortSignal) => void | Promise<void>;
  }>[];
  readonly postCommitEffects: readonly Readonly<{
    name: string;
    eventTypes: readonly string[];
  }>[];
  readonly administrationNavigation: readonly Readonly<{
    name: string;
    label: string;
    path: string;
    permissionId: string;
  }>[];
  readonly healthIndicators: readonly Readonly<{
    name: string;
    critical: boolean;
  }>[];
}

function invalid(): never {
  throw new TypeError("Extension definition is invalid");
}

function hasDataProperties(
  value: unknown,
  allowedKeys?: ReadonlySet<string>,
): value is Record<string, unknown> {
  if (
    typeof value !== "object"
    || value === null
    || Array.isArray(value)
    || isProxy(value)
  ) {
    return false;
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  return Object.entries(descriptors).every(([key, descriptor]) => (
    (allowedKeys === undefined || allowedKeys.has(key))
    && "value" in descriptor
  ));
}

function entries(value: unknown) {
  const resolved = value ?? [];
  if (
    !Array.isArray(resolved)
    || isProxy(resolved)
    || resolved.length > MAX_REGISTRATIONS
  ) {
    invalid();
  }
  return resolved;
}

function text(value: unknown, maximumLength = 128) {
  if (
    typeof value !== "string"
    || value.length < 1
    || value.length > maximumLength
  ) {
    invalid();
  }
  return value;
}

function segment(value: unknown) {
  const resolved = text(value, 64);
  if (!SEGMENT_PATTERN.test(resolved)) invalid();
  return resolved;
}

function uniqueNames(values: readonly string[]) {
  if (new Set(values).size !== values.length) invalid();
}

function localPath(value: unknown) {
  const path = text(value, 512);
  if (
    path.length < 2
    || !path.startsWith("/")
    || path.endsWith("/")
    || path.includes("//")
    || path.includes("\\")
    || path.includes("?")
    || path.includes("#")
    || ENCODED_SEPARATOR.test(path)
    || INVALID_PERCENT_ESCAPE.test(path)
  ) {
    invalid();
  }
  const parsed = new URL(path, PATH_BASE);
  const normalizedPath = parsed.pathname
    .replaceAll(/%7b/gi, "{")
    .replaceAll(/%7d/gi, "}");
  if (parsed.origin !== PATH_BASE.origin || normalizedPath !== path) invalid();
  return path;
}

function cloneJson(value: unknown): ExtensionJson {
  let nodes = 0;
  const ancestors = new Set<object>();
  const clone = (current: unknown, depth: number): ExtensionJson => {
    nodes += 1;
    if (nodes > MAX_JSON_NODES || depth > MAX_JSON_DEPTH) invalid();
    if (current === null || typeof current === "boolean") return current;
    if (typeof current === "number") {
      if (!Number.isFinite(current)) invalid();
      return current;
    }
    if (typeof current === "string") {
      if (current.length > MAX_JSON_STRING_LENGTH) invalid();
      return current;
    }
    if (Array.isArray(current)) {
      if (isProxy(current) || current.length > MAX_REGISTRATIONS) invalid();
      if (ancestors.has(current)) invalid();
      ancestors.add(current);
      const result = Object.freeze(current.map((item) => clone(item, depth + 1)));
      ancestors.delete(current);
      return result;
    }
    if (!hasDataProperties(current)) invalid();
    if (ancestors.has(current)) invalid();
    ancestors.add(current);
    const source = current as Record<string, unknown>;
    const keys = Object.keys(source);
    if (keys.length > MAX_REGISTRATIONS) invalid();
    const result: Record<string, ExtensionJson> = {};
    for (const key of keys) {
      if (
        key.length < 1
        || key.length > 256
        || key === "__proto__"
        || key === "prototype"
        || key === "constructor"
      ) {
        invalid();
      }
      result[key] = clone(source[key], depth + 1);
    }
    ancestors.delete(current);
    return Object.freeze(result);
  };
  return clone(value, 0);
}

function registrationEntries(
  value: unknown,
  allowedKeys: readonly string[],
) {
  const allowed = new Set(allowedKeys);
  return entries(value).map((entry) => {
    if (!hasDataProperties(entry, allowed)) invalid();
    return entry as Record<string, unknown>;
  });
}

function opaqueDeclarations(value: unknown) {
  const declarations = registrationEntries(value, ["name", "declaration"])
    .map((entry) => {
      const name = segment(entry.name);
      if (entry.declaration === undefined || entry.declaration === null) invalid();
      return Object.freeze({ name, declaration: entry.declaration });
    });
  uniqueNames(declarations.map(({ name }) => name));
  return Object.freeze(declarations);
}

export function defineReserbaseExtension(
  suppliedInput: ReserbaseExtensionInput,
): ReserbaseExtension {
  if (!hasDataProperties(suppliedInput, EXTENSION_KEYS)) invalid();
  const input = suppliedInput as unknown as Record<string, unknown>;
  const name = segment(input.name);
  if (RESERVED_EXTENSION_NAMES.has(name)) invalid();

  const permissions = registrationEntries(input.permissions, ["name", "description"])
    .map((entry) => {
      const permissionName = segment(entry.name);
      return Object.freeze({
        name: permissionName,
        description: text(entry.description, 255),
        permissionId: `reserbase.extension.${name}.${permissionName}`,
      });
    });
  uniqueNames(permissions.map(({ name: permissionName }) => permissionName));
  const permissionIds = new Map(permissions.map((permission) => (
    [permission.name, permission.permissionId]
  )));

  const routes = registrationEntries(
    input.routes,
    ["name", "path", "method", "permission", "openApi"],
  ).map((entry) => {
    const routeName = text(entry.name, 128);
    if (!ROUTE_NAME_PATTERN.test(routeName)) invalid();
    const path = localPath(entry.path);
    const method = entry.method;
    if (typeof method !== "string" || !METHODS.has(method)) invalid();
    const permissionId = permissionIds.get(segment(entry.permission));
    if (permissionId === undefined) invalid();
    const openApi = cloneJson(entry.openApi);
    if (
      typeof openApi !== "object"
      || openApi === null
      || Array.isArray(openApi)
      || Object.hasOwn(openApi, "operationId")
    ) {
      invalid();
    }
    return Object.freeze({
      name: routeName,
      path: `/extensions/${name}${path}`,
      method: method as ExtensionRouteMethod,
      operationId: `extension.${name}.${routeName}`,
      permissionId,
      openApi: openApi as Readonly<Record<string, ExtensionJson>>,
    });
  });
  uniqueNames(routes.map(({ name: routeName }) => routeName));
  uniqueNames(routes.map(({ method, path }) => `${method} ${path}`));
  const templates = routes.map(({ method, path }) => ({ method, segments: extensionPathSegments(path) }));
  if (templates.some((entry, index) => templates.slice(0, index).some(
    (previous) => routeTemplatesConflict(previous, entry),
  ))) {
    throw new TypeError("Extension route templates have a collision.");
  }

  const schemas = registrationEntries(input.schemas, ["name", "schema"])
    .map((entry) => {
      const schemaName = text(entry.name, 128);
      if (!SCHEMA_NAME_PATTERN.test(schemaName)) invalid();
      const schema = cloneJson(entry.schema);
      if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
        invalid();
      }
      return Object.freeze({
        name: schemaName,
        schemaName: `extension.${name}.${schemaName}`,
        schema: schema as Readonly<Record<string, ExtensionJson>>,
      });
    });
  uniqueNames(schemas.map(({ name: schemaName }) => schemaName));

  const preCommitValidators = registrationEntries(
    input.preCommitValidators,
    ["name", "timeoutMilliseconds", "validate"],
  ).map((entry) => {
    const validatorName = segment(entry.name);
    if (
      !Number.isInteger(entry.timeoutMilliseconds)
      || (entry.timeoutMilliseconds as number) < 1
      || (entry.timeoutMilliseconds as number) > MAX_VALIDATOR_TIMEOUT_MILLISECONDS
      || typeof entry.validate !== "function"
    ) {
      invalid();
    }
    return Object.freeze({
      name: validatorName,
      timeoutMilliseconds: entry.timeoutMilliseconds as number,
      validate: entry.validate as (value: unknown, signal: AbortSignal) => void | Promise<void>,
    });
  });
  uniqueNames(preCommitValidators.map(({ name: validatorName }) => validatorName));

  const postCommitEffects = registrationEntries(
    input.postCommitEffects,
    ["name", "eventTypes"],
  ).map((entry) => {
    const effectName = segment(entry.name);
    const eventTypes = entries(entry.eventTypes).map((eventType) => {
      const resolved = text(eventType, 128);
      if (!EVENT_TYPE_PATTERN.test(resolved)) invalid();
      return resolved;
    });
    if (eventTypes.length === 0) invalid();
    uniqueNames(eventTypes);
    return Object.freeze({ name: effectName, eventTypes: Object.freeze(eventTypes) });
  });
  uniqueNames(postCommitEffects.map(({ name: effectName }) => effectName));

  const administrationNavigation = registrationEntries(
    input.administrationNavigation,
    ["name", "label", "path", "permission"],
  ).map((entry) => {
    const navigationName = segment(entry.name);
    const permissionId = permissionIds.get(segment(entry.permission));
    if (permissionId === undefined) invalid();
    return Object.freeze({
      name: navigationName,
      label: text(entry.label, 128),
      path: `/extensions/${name}${localPath(entry.path)}`,
      permissionId,
    });
  });
  uniqueNames(administrationNavigation.map(({ name: itemName }) => itemName));

  const healthIndicators = registrationEntries(
    input.healthIndicators,
    ["name", "critical"],
  ).map((entry) => {
    if (typeof entry.critical !== "boolean") invalid();
    return Object.freeze({
      name: segment(entry.name),
      critical: entry.critical,
    });
  });
  uniqueNames(healthIndicators.map(({ name: indicatorName }) => indicatorName));

  const extension = Object.freeze({
    name,
    permissions: Object.freeze(permissions),
    routes: Object.freeze(routes),
    schemas: Object.freeze(schemas),
    entities: opaqueDeclarations(input.entities),
    migrations: opaqueDeclarations(input.migrations),
    preCommitValidators: Object.freeze(preCommitValidators),
    postCommitEffects: Object.freeze(postCommitEffects),
    administrationNavigation: Object.freeze(administrationNavigation),
    healthIndicators: Object.freeze(healthIndicators),
  });
  definedExtensions.add(extension);
  return extension;
}

export function requireDefinedReserbaseExtension(
  value: unknown,
): ReserbaseExtension {
  if (
    typeof value !== "object"
    || value === null
    || !definedExtensions.has(value)
  ) {
    throw new TypeError("Extension runtime registration is invalid");
  }
  return value as ReserbaseExtension;
}
