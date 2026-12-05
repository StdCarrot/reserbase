import { isDeepStrictEqual } from "node:util";

import type { ReserbaseExtension } from "./extension-definition.js";

type Schema = Readonly<Record<string, unknown>>;
type Validate = (value: unknown) => boolean;

const annotations = new Set(["title", "description", "example", "examples", "default", "deprecated"]);
const constraints = new Set([
  "type", "enum", "const", "properties", "required", "additionalProperties", "minProperties",
  "maxProperties", "items", "minItems", "maxItems", "minLength", "maxLength",
  "pattern", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum",
]);
const jsonTypes = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);

function invalid(): never {
  throw new TypeError("Extension route schema is invalid or unsupported.");
}

export function extensionSchemaRecord(value: unknown): Schema {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid();
  return value as Schema;
}

function bound(value: unknown, count = false) {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)
    || (count && (!Number.isSafeInteger(value) || value < 0))) invalid();
  return value;
}

function inRange(value: number, minimum?: number, maximum?: number) {
  return (minimum === undefined || value >= minimum) && (maximum === undefined || value <= maximum);
}

function matchesType(value: unknown, type: string) {
  if (type === "null") return value === null;
  if (type === "array") return Array.isArray(value);
  if (type === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  if (type === "integer") return Number.isSafeInteger(value);
  return typeof value === type;
}

export function extensionRouteSchemaCompiler(extension: ReserbaseExtension) {
  const schemas = new Map(extension.schemas.map(({ schemaName, schema }) => [schemaName, schema]));
  let compiledNodes = 0;

  function resolve(value: unknown, ancestry: ReadonlySet<string>) {
    const schema = extensionSchemaRecord(value);
    if (!Object.hasOwn(schema, "$ref")) return { schema, ancestry };
    const reference = /^#\/components\/schemas\/([A-Za-z0-9.-]+)$/u
      .exec(typeof schema.$ref === "string" ? schema.$ref : "")?.[1];
    const referenced = reference === undefined ? undefined : schemas.get(reference);
    if (reference === undefined || referenced === undefined || ancestry.has(reference) || ancestry.size >= 16
      || Object.keys(schema).some((key) => key !== "$ref" && !annotations.has(key))) invalid();
    return resolve(referenced, new Set([...ancestry, reference]));
  }

  function compile(value: unknown, previous: ReadonlySet<string> = new Set()): Validate {
    compiledNodes += 1;
    if (compiledNodes > 16_384) invalid();
    if (typeof value === "boolean") return () => value;
    const { schema, ancestry } = resolve(value, previous);
    if (Object.keys(schema).some((key) => !constraints.has(key) && !annotations.has(key))) invalid();
    const rawTypes = schema.type === undefined ? [] : Array.isArray(schema.type) ? schema.type : [schema.type];
    if (rawTypes.some((type) => typeof type !== "string" || !jsonTypes.has(type))
      || new Set(rawTypes).size !== rawTypes.length
      || (schema.type !== undefined && rawTypes.length === 0)
      || (schema.enum !== undefined && (!Array.isArray(schema.enum) || schema.enum.length === 0))) invalid();
    const types = rawTypes as string[];
    const values = schema.enum as readonly unknown[] | undefined;
    const hasConstant = Object.hasOwn(schema, "const");
    const properties = new Map(Object.entries(extensionSchemaRecord(schema.properties === undefined ? {} : schema.properties))
      .map(([key, subschema]) => [key, compile(subschema, ancestry)]));
    const rawRequired = schema.required === undefined ? [] : schema.required;
    if (!Array.isArray(rawRequired) || rawRequired.some((key) => typeof key !== "string")
      || new Set(rawRequired).size !== rawRequired.length) invalid();
    const required = rawRequired as string[];
    const additional = schema.additionalProperties === undefined
      ? () => true
      : compile(schema.additionalProperties, ancestry);
    const items = schema.items === undefined ? () => true : compile(schema.items, ancestry);
    const minLength = bound(schema.minLength, true);
    const maxLength = bound(schema.maxLength, true);
    const minItems = bound(schema.minItems, true);
    const maxItems = bound(schema.maxItems, true);
    const minProperties = bound(schema.minProperties, true);
    const maxProperties = bound(schema.maxProperties, true);
    const minimum = bound(schema.minimum);
    const maximum = bound(schema.maximum);
    const exclusiveMinimum = bound(schema.exclusiveMinimum);
    const exclusiveMaximum = bound(schema.exclusiveMaximum);
    if (schema.pattern !== undefined && typeof schema.pattern !== "string") invalid();
    const pattern = typeof schema.pattern === "string" ? new RegExp(schema.pattern, "u") : undefined;

    return (actual) => {
      if ((types.length > 0 && !types.some((type) => matchesType(actual, type)))
        || (values !== undefined && !values.some((entry) => isDeepStrictEqual(entry, actual)))
        || (hasConstant && !isDeepStrictEqual(schema.const, actual))) return false;
      if (typeof actual === "string") {
        return inRange(Array.from(actual).length, minLength, maxLength)
          && (pattern === undefined || pattern.test(actual));
      }
      if (typeof actual === "number") {
        return Number.isFinite(actual) && inRange(actual, minimum, maximum)
          && (exclusiveMinimum === undefined || actual > exclusiveMinimum)
          && (exclusiveMaximum === undefined || actual < exclusiveMaximum);
      }
      if (Array.isArray(actual)) {
        return inRange(actual.length, minItems, maxItems) && actual.every(items);
      }
      if (actual === null || typeof actual !== "object") return true;
      const fields = Object.entries(actual);
      return inRange(fields.length, minProperties, maxProperties)
        && required.every((key) => Object.hasOwn(actual, key))
        && fields.every(([key, field]) => (properties.get(key) ?? additional)(field));
    };
  }

  return {
    compile,
    body(value: unknown) {
      const { schema } = resolve(value, new Set());
      if (schema.type !== "object" || schema.additionalProperties !== false) invalid();
      const keys = Object.keys(extensionSchemaRecord(schema.properties === undefined ? {} : schema.properties));
      const required = Array.isArray(schema.required) ? schema.required as string[] : [];
      if (required.some((key) => !keys.includes(key))) invalid();
      return { keys: Object.freeze(keys), required, validate: compile(value) };
    },
  };
}
