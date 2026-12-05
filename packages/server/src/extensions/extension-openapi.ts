import { isProxy } from "node:util/types";
import { extensionPathSegments, routeTemplatesConflict } from "./extension-route-path.js";

import type {
  ExtensionJson,
  ReserbaseExtension,
} from "./extension-definition.js";

export interface ComposedOpenApiDocument {
  readonly openapi: string;
  readonly info: Readonly<Record<string, ExtensionJson>>;
  readonly paths: Readonly<Record<string, Readonly<Record<string, ExtensionJson>>>>;
  readonly components: Readonly<{
    schemas: Readonly<Record<string, Readonly<Record<string, ExtensionJson>>>>;
  }>;
  readonly "x-reserbase-permissions": readonly string[];
  readonly [key: string]: unknown;
}

function collision(): never {
  throw new TypeError("Extension OpenAPI composition has a collision");
}

function invalid(): never {
  throw new TypeError("Core OpenAPI fragment is invalid");
}

function isPlainDataObject(value: unknown): value is Record<string, unknown> {
  if (
    typeof value !== "object"
    || value === null
    || Array.isArray(value)
    || isProxy(value)
  ) {
    return false;
  }
  return Object.values(Object.getOwnPropertyDescriptors(value)).every(
    (descriptor) => "value" in descriptor,
  );
}

function cloneJson(value: unknown, ancestors = new Set<object>()): ExtensionJson {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) invalid();
    return value;
  }
  if (Array.isArray(value)) {
    if (isProxy(value) || ancestors.has(value)) invalid();
    ancestors.add(value);
    const cloned = Object.freeze(value.map((item) => cloneJson(item, ancestors)));
    ancestors.delete(value);
    return cloned;
  }
  if (!isPlainDataObject(value) || ancestors.has(value)) invalid();
  ancestors.add(value);
  const result: Record<string, ExtensionJson> = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === "__proto__" || key === "prototype" || key === "constructor") {
      invalid();
    }
    result[key] = cloneJson(item, ancestors);
  }
  ancestors.delete(value);
  return Object.freeze(result);
}

function object(value: unknown) {
  if (!isPlainDataObject(value)) invalid();
  return value;
}

function operationIds(paths: Record<string, unknown>) {
  const ids = new Set<string>();
  for (const pathItem of Object.values(paths)) {
    const methods = object(pathItem);
    for (const operation of Object.values(methods)) {
      if (!isPlainDataObject(operation)) continue;
      const operationId = operation.operationId;
      if (operationId === undefined) continue;
      if (typeof operationId !== "string" || ids.has(operationId)) collision();
      ids.add(operationId);
    }
  }
  return ids;
}

export function composeExtensionOpenApi(
  coreFragment: Readonly<Record<string, unknown>>,
  suppliedExtensions: readonly ReserbaseExtension[],
): ComposedOpenApiDocument {
  if (!Array.isArray(suppliedExtensions) || isProxy(suppliedExtensions)) invalid();
  const cloned = cloneJson(coreFragment);
  if (!isPlainDataObject(cloned)) invalid();
  const openapi = cloned.openapi;
  const info = cloned.info;
  const sourcePaths = cloned.paths;
  const sourceComponents = cloned.components;
  const sourcePermissions = cloned["x-reserbase-permissions"];
  if (
    typeof openapi !== "string"
    || !isPlainDataObject(info)
    || !isPlainDataObject(sourcePaths)
    || !isPlainDataObject(sourceComponents)
    || !isPlainDataObject(sourceComponents.schemas)
    || !Array.isArray(sourcePermissions)
    || sourcePermissions.some((permission) => typeof permission !== "string")
  ) {
    invalid();
  }

  const extensions = [...suppliedExtensions].sort((left, right) => (
    left.name.localeCompare(right.name)
  ));
  if (new Set(extensions.map(({ name }) => name)).size !== extensions.length) {
    collision();
  }
  const paths: Record<string, Record<string, ExtensionJson>> = Object.fromEntries(
    Object.entries(sourcePaths).map(([path, pathItem]) => [
      path,
      { ...(pathItem as Record<string, ExtensionJson>) },
    ]),
  );
  const corePathNames = new Set(Object.keys(paths));
  const schemas: Record<string, Readonly<Record<string, ExtensionJson>>> = {
    ...(sourceComponents.schemas as Record<
      string,
      Readonly<Record<string, ExtensionJson>>
    >),
  };
  const permissions = [...sourcePermissions] as string[];
  const permissionSet = new Set(permissions);
  if (permissionSet.size !== permissions.length) collision();
  const operations = operationIds(sourcePaths);
  const templates = Object.entries(paths).flatMap(([path, item]) => (
    Object.keys(item).filter((method) => ["get", "post", "put", "patch", "delete"].includes(method))
      .map((method) => ({ method, segments: extensionPathSegments(path) }))
  ));

  for (const extension of extensions) {
    for (const permission of extension.permissions) {
      if (permissionSet.has(permission.permissionId)) collision();
      permissionSet.add(permission.permissionId);
      permissions.push(permission.permissionId);
    }
    for (const schema of extension.schemas) {
      if (Object.hasOwn(schemas, schema.schemaName)) collision();
      schemas[schema.schemaName] = schema.schema;
    }
    for (const route of extension.routes) {
      if (corePathNames.has(route.path) || operations.has(route.operationId)) {
        collision();
      }
      const method = route.method.toLowerCase();
      const template = { method, segments: extensionPathSegments(route.path) };
      if (templates.some((previous) => routeTemplatesConflict(previous, template))) collision();
      templates.push(template);
      const pathItem = paths[route.path] ?? {};
      if (Object.hasOwn(pathItem, method)) collision();
      operations.add(route.operationId);
      pathItem[method] = Object.freeze({
        ...route.openApi,
        operationId: route.operationId,
      });
      paths[route.path] = pathItem;
    }
  }

  const result: Record<string, ExtensionJson> = {
    ...(cloned as Record<string, ExtensionJson>),
    paths: Object.freeze(Object.fromEntries(Object.entries(paths).map(
      ([path, pathItem]) => [path, Object.freeze(pathItem)],
    ))),
    components: Object.freeze({
      ...(sourceComponents as Record<string, ExtensionJson>),
      schemas: Object.freeze(schemas),
    }),
    "x-reserbase-permissions": Object.freeze(permissions),
  };
  return Object.freeze(result) as unknown as ComposedOpenApiDocument;
}
