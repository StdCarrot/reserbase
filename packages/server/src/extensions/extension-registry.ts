import { createHash, randomUUID } from "node:crypto";
import { types as utilTypes } from "node:util";

import {
  createApplicationResult,
  createAuditAppendInput,
  requireCreatedOperationScope,
  requireOrganizationContext,
  StableError,
  type ApplicationResult,
  type AuditStore,
  type OrganizationOperationScope,
  type PublicAuthorityRequirement,
  type ReserbaseRequestContext,
  type TrustedOrganizationContext,
} from "@reserbase/core";

import type {
  PublicAuthorizationService,
  PublicAuthorizationTarget,
} from "../authorization/authorization-service.js";
import { decodePathParameter, MAXIMUM_IDEMPOTENCY_KEY_LENGTH } from "../http/request-schema.js";
import {
  createPublicOperationDefinition,
  type PublicOperationDefinition,
  type PublicOperationSuccess,
} from "../operations/core-operation-catalog.js";
import type { PublicMutationExecutor } from "../operations/public-mutation-executor.js";
import {
  requireDefinedReserbaseExtension,
  type ReserbaseExtension,
} from "./extension-definition.js";
import { runExtensionPreCommitValidators } from "./extension-hooks.js";
import { extensionParameterName, extensionPathSegments, staticSegmentCount } from "./extension-route-path.js";
import { extensionRouteSchemaCompiler, extensionSchemaRecord } from "./extension-route-schema.js";

const registries = new WeakSet<object>();
const MAX_RUNTIME_ENTRIES = 256;

export interface ExtensionRouteRequest {
  readonly body: Readonly<Record<string, unknown>>;
  readonly parameters: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, unknown>>;
}

export interface ExtensionRouteInvocation extends ExtensionRouteRequest {
  readonly context: TrustedOrganizationContext;
  readonly operationScope: OrganizationOperationScope;
  readonly idempotencyKey?: string;
  readonly transactionContext?: unknown;
}

export interface ExtensionMutationBindings {
  readonly audit: AuditStore;
  readonly mutationExecutor: PublicMutationExecutor;
  readonly transactionContext: unknown;
}

export interface ExtensionRouteRuntime {
  readonly name: string;
  readonly authorities: readonly PublicAuthorityRequirement[];
  readonly organizationContextRequired: true;
  readonly idempotencyRequired: boolean;
  readonly success: PublicOperationSuccess;
  readonly errorCodes: readonly string[];
  readonly scenarioIds: readonly string[];
  readonly bodyKeys?: readonly string[];
  readonly bodyRequired?: boolean;
  readonly queryKeys?: readonly string[];
  readonly numericQueryKeys?: readonly string[];
  readonly validatorNames?: readonly string[];
  readonly resolveAuthorizationTarget?: (
    input: ExtensionRouteRequest,
  ) => PublicAuthorizationTarget;
  readonly audit?: Readonly<{
    action: string;
    targetType: string;
    targetIdField: Readonly<{ source: "parameters" | "body"; name: string }>;
  }>;
  readonly handle: (
    input: ExtensionRouteInvocation,
  ) => Promise<ApplicationResult>;
}

export interface ExtensionRuntimeRegistration {
  readonly extension: ReserbaseExtension;
  readonly routes?: readonly ExtensionRouteRuntime[];
  readonly administrationPages?: readonly Readonly<{
    name: string;
    render: (...arguments_: never[]) => unknown;
  }>[];
  readonly healthChecks?: readonly Readonly<{
    name: string;
    check: (signal?: AbortSignal) => Promise<Readonly<{
      status: "available" | "degraded" | "unavailable";
      errorCode?: string;
    }>>;
  }>[];
  readonly providerAdapters?: readonly Readonly<{
    name: string;
    declaration: unknown;
  }>[];
}

interface CompiledExtensionRoute {
  readonly extensionName: string;
  readonly metadata: ReserbaseExtension["routes"][number];
  readonly runtime: ExtensionRouteRuntime;
  readonly definition: PublicOperationDefinition;
  readonly segments: readonly string[];
  readonly validators: ReserbaseExtension["preCommitValidators"];
  readonly contract: ReturnType<typeof routeContract>;
}

export interface ExtensionRouteMatch {
  readonly extensionName: string;
  readonly operationId: string;
  readonly method: ReserbaseExtension["routes"][number]["method"];
  readonly definition: PublicOperationDefinition;
  readonly parameters: Readonly<Record<string, string>>;
  readonly bodyKeys: readonly string[];
  readonly bodyRequired: boolean;
  readonly validateBody: (value: unknown) => boolean;
  readonly queryKeys: readonly string[];
  readonly numericQueryKeys: readonly string[];
}

export interface ExtensionRegistry {
  readonly extensions: readonly ReserbaseExtension[];
  readonly entities: readonly Readonly<{
    extensionName: string;
    name: string;
    declaration: unknown;
  }>[];
  readonly migrations: readonly Readonly<{
    extensionName: string;
    name: string;
    declaration: unknown;
  }>[];
  readonly administrationPages: readonly Readonly<{
    extensionName: string;
    name: string;
    label: string;
    path: string;
    permissionId: string;
    capability: string;
    render: (...arguments_: never[]) => unknown;
  }>[];
  readonly clientCapabilities: Readonly<Record<string, string>>;
  readonly providerAdapters: readonly Readonly<{
    extensionName: string;
    name: string;
    declaration: unknown;
  }>[];
  readonly postCommitEffects: readonly Readonly<{
    extensionName: string;
    name: string;
    eventTypes: readonly string[];
  }>[];
  readonly healthIndicators: readonly Readonly<{
    extensionName: string;
    name: string;
    critical: boolean;
    check(signal?: AbortSignal): Promise<ReturnType<typeof healthResult>>;
  }>[];
  match(path: string): readonly ExtensionRouteMatch[];
  invoke(
    match: ExtensionRouteMatch,
    input: Readonly<{
      context: ReserbaseRequestContext;
      body: Readonly<Record<string, unknown>>;
      query: Readonly<Record<string, unknown>>;
      idempotencyKey?: string;
    }>,
  ): Promise<ApplicationResult>;
  checkHealth(): Promise<readonly Readonly<{
    extensionName: string;
    name: string;
    critical: boolean;
    status: "available" | "degraded" | "unavailable";
    errorCode?: string;
  }>[]>;
}

function invalid(): never {
  throw new TypeError("Extension runtime registration is invalid");
}

function collision(): never {
  throw new TypeError("Extension runtime registration has a collision");
}

function entries<T>(value: readonly T[] | undefined): readonly T[] {
  const resolved = value ?? [];
  if (
    !Array.isArray(resolved)
    || utilTypes.isProxy(resolved)
    || resolved.length > MAX_RUNTIME_ENTRIES
  ) {
    invalid();
  }
  return resolved;
}

function record(
  value: unknown,
  allowedKeys?: ReadonlySet<string>,
): value is Readonly<Record<string, unknown>> {
  if (
    typeof value !== "object"
    || value === null
    || Array.isArray(value)
    || utilTypes.isProxy(value)
  ) {
    return false;
  }
  return Reflect.ownKeys(value).every((key) => {
    if (typeof key !== "string" || (allowedKeys !== undefined && !allowedKeys.has(key))) {
      return false;
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor !== undefined && "value" in descriptor;
  });
}

function registeredRecord(value: unknown, allowedKeys: readonly string[]) {
  if (!record(value, new Set(allowedKeys))) invalid();
  return value;
}

function strings(value: readonly string[] | undefined) {
  const values = entries(value);
  if (values.some((entry) => typeof entry !== "string" || entry.length === 0)) {
    invalid();
  }
  if (new Set(values).size !== values.length) collision();
  return Object.freeze([...values]);
}

function runtimeByName<T extends Readonly<{ name: string }>>(
  value: readonly T[] | undefined,
  allowedKeys: readonly string[],
) {
  const values = entries(value);
  const allowed = new Set(allowedKeys);
  if (values.some((entry) => (
    !record(entry, allowed) || typeof entry.name !== "string"
  ))) {
    invalid();
  }
  const result = new Map(values.map((entry) => [entry.name, entry]));
  if (result.size !== values.length) collision();
  return result;
}

function requireCompleteNames(
  expected: readonly Readonly<{ name: string }>[],
  actual: ReadonlyMap<string, unknown>,
) {
  if (
    expected.length !== actual.size
    || expected.some(({ name }) => !actual.has(name))
  ) {
    invalid();
  }
}

function capability(permissionId: string) {
  const digest = createHash("sha256").update(permissionId, "utf8").digest("hex");
  return `extension${digest.slice(0, 24)}`;
}

function matchPath(route: CompiledExtensionRoute, path: string) {
  const supplied = path === "/" ? [] : path.slice(1).split("/");
  if (supplied.length !== route.segments.length || route.segments.some(
    (segment, index) => extensionParameterName(segment) === undefined && segment !== supplied[index],
  )) return undefined;
  const parameters: Record<string, string> = {};
  for (let index = 0; index < route.segments.length; index += 1) {
    const name = extensionParameterName(route.segments[index]!);
    if (name !== undefined) parameters[name] = decodePathParameter(supplied[index]!);
  }
  return Object.freeze(parameters);
}

const statusByResult = { VALUE: "200", CREATED: "201", ACCEPTED: "202", EMPTY: "204" } as const;
const auditFieldName = /^[A-Za-z][A-Za-z0-9]*(?:Id|Identifier)$/u;
const auditIdentifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/u;

function routeContract(
  extension: ReserbaseExtension,
  route: ReserbaseExtension["routes"][number],
  runtime: ExtensionRouteRuntime,
  segments: readonly string[],
) {
  const compiler = extensionRouteSchemaCompiler(extension);
  const body = route.openApi.requestBody === undefined
    ? undefined
    : extensionSchemaRecord(route.openApi.requestBody);
  const bodyRequired = body?.required === true;
  if (body?.required !== undefined && typeof body.required !== "boolean") invalid();
  if (body !== undefined && route.method === "GET") invalid();
  const bodyContent = body === undefined ? undefined : extensionSchemaRecord(body.content);
  if (bodyContent !== undefined && Object.keys(bodyContent).some((key) => key !== "application/json")) invalid();
  const request = body === undefined ? undefined : compiler.body(
    extensionSchemaRecord(bodyContent?.["application/json"]).schema,
  );
  const bodyKeys = request?.keys ?? Object.freeze([]);
  const declaredBodyKeys = runtime.bodyKeys === undefined ? undefined : strings(runtime.bodyKeys);
  if ((declaredBodyKeys !== undefined && (
    declaredBodyKeys.length !== bodyKeys.length || declaredBodyKeys.some((key) => !bodyKeys.includes(key))
  )) || (runtime.bodyRequired !== undefined && runtime.bodyRequired !== bodyRequired)) invalid();

  const pathNames = new Set(segments.flatMap((segment) => extensionParameterName(segment) ?? []));
  const parameters = route.openApi.parameters ?? [];
  if (!Array.isArray(parameters)) invalid();
  const query = new Map<string, Readonly<{ numeric: boolean; required: boolean; validate: (value: unknown) => boolean }>>();
  const path = new Map<string, (value: unknown) => boolean>();
  let declaresIdempotencyKey = false;
  for (const entry of parameters) {
    const parameter = extensionSchemaRecord(entry);
    const { name, required, in: location, style, explode, allowReserved } = parameter;
    if (location === "header") {
      const schema = extensionSchemaRecord(parameter.schema);
      if (typeof name !== "string" || name.toLowerCase() !== "idempotency-key"
        || declaresIdempotencyKey || route.method === "GET"
        || required !== runtime.idempotencyRequired
        || style !== undefined || explode !== undefined || allowReserved !== undefined
        || schema.type !== "string" || schema.minLength !== 1
        || schema.maxLength !== MAXIMUM_IDEMPOTENCY_KEY_LENGTH
        || Object.keys(schema).length !== 3) invalid();
      declaresIdempotencyKey = true;
      continue;
    }
    if (typeof name !== "string" || !/^[A-Za-z][A-Za-z0-9_]*$/u.test(name)
      || name === "constructor" || name === "prototype"
      || (required !== undefined && typeof required !== "boolean")
      || (style !== undefined && style !== (location === "path" ? "simple" : "form"))
      || (explode !== undefined && explode !== (location === "query"))
      || (allowReserved !== undefined && allowReserved !== false)) invalid();
    const schema = extensionSchemaRecord(parameter.schema);
    const validate = compiler.compile(schema);
    if (location === "path") {
      if (!pathNames.has(name) || path.has(name) || required !== true || schema.type !== "string") invalid();
      path.set(name, validate);
    } else if (location === "query") {
      if (query.has(name) || (schema.type !== "integer" && schema.type !== "string")) invalid();
      query.set(name, { numeric: schema.type === "integer", required: required === true, validate });
    } else {
      invalid();
    }
  }
  if (path.size !== pathNames.size || (runtime.idempotencyRequired && !declaresIdempotencyKey)) invalid();
  const queryKeys = Object.freeze([...query.keys()]);
  const numericQueryKeys = Object.freeze([...query].filter(([, { numeric }]) => numeric).map(([name]) => name));
  for (const [supplied, compiled] of [[runtime.queryKeys, queryKeys], [runtime.numericQueryKeys, numericQueryKeys]] as const) {
    if (supplied === undefined) continue;
    const declared = strings(supplied);
    if (declared.length !== compiled.length || declared.some((key) => !compiled.includes(key))) invalid();
  }

  const responses = extensionSchemaRecord(route.openApi.responses);
  const success = runtime.success;
  const status = statusByResult[success];
  if (Object.keys(responses).filter((key) => /^2/u.test(key)).length !== 1
    || !Object.hasOwn(responses, status)) invalid();
  const response = extensionSchemaRecord(responses[status]);
  const media = response.content === undefined ? undefined : extensionSchemaRecord(response.content);
  if (media !== undefined && (status === "204" || Object.keys(media).some((key) => key !== "application/json"))) invalid();
  const responseSchema = media === undefined ? undefined
    : compiler.compile(extensionSchemaRecord(media["application/json"]).schema);

  const publishedErrors = route.openApi["x-reserbase-errors"];
  if (!Array.isArray(publishedErrors) || publishedErrors.length !== runtime.errorCodes.length
    || new Set(publishedErrors).size !== publishedErrors.length
    || publishedErrors.some((code) => typeof code !== "string" || !runtime.errorCodes.includes(code))) invalid();
  if ((runtime.validatorNames?.length ?? 0) > 0 && !runtime.errorCodes.includes("EXTENSION_VALIDATION_TIMEOUT")) invalid();

  const target = runtime.audit?.targetIdField;
  if (target !== undefined && (
    !record(target, new Set(["source", "name"])) || typeof target.name !== "string"
    || !auditFieldName.test(target.name)
    || !(target.source === "body" ? request?.required.includes(target.name)
      : target.source === "parameters" && pathNames.has(target.name))
  )) invalid();

  return Object.freeze({
    bodyKeys,
    bodyRequired,
    queryKeys,
    numericQueryKeys,
    validateBody: request?.validate ?? ((value: unknown) => record(value) && Object.keys(value).length === 0),
    validateRequest(input: ExtensionRouteRequest) {
      if ((request === undefined ? Object.keys(input.body).length !== 0
        : (bodyRequired || Object.keys(input.body).length !== 0) && !request.validate(input.body))
        || Object.keys(input.query).some((key) => !query.has(key))
        || [...query].some(([key, rule]) => (
          Object.hasOwn(input.query, key) ? !rule.validate(input.query[key]) : rule.required
        ))
        || [...path].some(([key, validate]) => !validate(input.parameters[key]))) {
        throw new TypeError("The extension request does not match its public contract.");
      }
    },
    validateResult(input: ApplicationResult) {
      if (input.category !== success || (responseSchema !== undefined && !responseSchema(input.payload))) {
        throw new Error("Extension result does not match its public contract.");
      }
      return input;
    },
  });
}

function reviewedError(error: unknown, definition: PublicOperationDefinition): never {
  if (error instanceof StableError && definition.errorCodes.includes(error.code)) {
    throw new StableError(error.code, "The extension could not complete the operation.");
  }
  throw new Error("The extension could not complete the operation.", { cause: error });
}

function publicDefinition(
  route: ReserbaseExtension["routes"][number],
  runtime: ExtensionRouteRuntime,
) {
  if (
    runtime.organizationContextRequired !== true
    || !Array.isArray(runtime.authorities)
    || runtime.authorities.length === 0
    || typeof runtime.idempotencyRequired !== "boolean"
    || typeof runtime.handle !== "function"
    || (route.method === "GET" && runtime.idempotencyRequired)
  ) {
    invalid();
  }
  const mutation = route.method !== "GET";
  return createPublicOperationDefinition({
    operationId: route.operationId,
    authorization: {
      alternatives: runtime.authorities.map((authority) => ({
        permissionIds: [route.permissionId],
        authority,
      })),
    },
    anonymousAccess: { allowed: false },
    organizationContextRequired: true,
    mutation,
    idempotencyRequired: runtime.idempotencyRequired,
    idempotencyScope: mutation ? "PRINCIPAL_OR_SERVICE_PRINCIPAL" : "NONE",
    resultPolicy: "APPLICATION",
    success: runtime.success,
    errorCodes: runtime.errorCodes,
    scenarioIds: runtime.scenarioIds,
  });
}

function healthResult(value: unknown) {
  if (!record(value, new Set(["status", "errorCode"]))) invalid();
  if (
    value.status !== "available"
    && value.status !== "degraded"
    && value.status !== "unavailable"
  ) {
    invalid();
  }
  if (value.errorCode !== undefined && typeof value.errorCode !== "string") {
    invalid();
  }
  return Object.freeze({
    status: value.status,
    ...(value.errorCode === undefined ? {} : { errorCode: value.errorCode }),
  });
}

export function createExtensionRegistry(config: Readonly<{
  registrations: readonly ExtensionRuntimeRegistration[];
  authorization: PublicAuthorizationService;
  mutationExecutor: PublicMutationExecutor;
  audit: AuditStore;
  mutationTransaction?: (
    scope: OrganizationOperationScope,
    run: (bindings: ExtensionMutationBindings) => Promise<ApplicationResult>,
  ) => Promise<ApplicationResult>;
}>): ExtensionRegistry {
  if (
    !record(config, new Set([
      "registrations",
      "authorization",
      "mutationExecutor",
      "audit",
      "mutationTransaction",
    ]))
    || typeof config.authorization?.authorize !== "function"
    || typeof config.mutationExecutor?.execute !== "function"
    || typeof config.audit?.append !== "function"
    || (config.mutationTransaction !== undefined && typeof config.mutationTransaction !== "function")
  ) {
    invalid();
  }
  const registrations = entries(config.registrations);
  const extensionNames = new Set<string>();
  const permissionIds = new Set<string>();
  const routeKeys = new Set<string>();
  const entityNames = new Set<string>();
  const migrationNames = new Set<string>();
  const validatorNames = new Set<string>();
  const navigationPaths = new Set<string>();
  const providerNames = new Set<string>();
  const healthNames = new Set<string>();
  const extensions: ReserbaseExtension[] = [];
  const routes: CompiledExtensionRoute[] = [];
  const entities: ExtensionRegistry["entities"][number][] = [];
  const migrations: ExtensionRegistry["migrations"][number][] = [];
  const administrationPages: ExtensionRegistry["administrationPages"][number][] = [];
  const clientCapabilities: Record<string, string> = {};
  const providerAdapters: ExtensionRegistry["providerAdapters"][number][] = [];
  const postCommitEffects: ExtensionRegistry["postCommitEffects"][number][] = [];
  const healthChecks: ExtensionRegistry["healthIndicators"][number][] = [];
  const issuedMatches = new WeakMap<ExtensionRouteMatch, CompiledExtensionRoute>();

  for (const registration of registrations) {
    registeredRecord(registration, [
      "extension",
      "routes",
      "administrationPages",
      "healthChecks",
      "providerAdapters",
    ]);
    const extension = requireDefinedReserbaseExtension(registration.extension);
    if (extensionNames.has(extension.name)) collision();
    extensionNames.add(extension.name);
    extensions.push(extension);
    for (const permission of extension.permissions) {
      if (permissionIds.has(permission.permissionId)) collision();
      permissionIds.add(permission.permissionId);
    }

    const routeRuntime = runtimeByName(registration.routes, [
      "name",
      "authorities",
      "organizationContextRequired",
      "idempotencyRequired",
      "success",
      "errorCodes",
      "scenarioIds",
      "bodyKeys",
      "bodyRequired",
      "queryKeys",
      "numericQueryKeys",
      "validatorNames",
      "resolveAuthorizationTarget",
      "audit",
      "handle",
    ]);
    requireCompleteNames(extension.routes, routeRuntime);
    const validators = new Map(extension.preCommitValidators.map((validator) => (
      [validator.name, validator]
    )));
    for (const validator of extension.preCommitValidators) {
      if (validatorNames.has(validator.name)) collision();
      validatorNames.add(validator.name);
    }
    for (const route of extension.routes) {
      const runtime = routeRuntime.get(route.name)!;
      const routeKey = `${route.method} ${route.path}`;
      if (routeKeys.has(routeKey)) collision();
      routeKeys.add(routeKey);
      const validatorIds = strings(runtime.validatorNames);
      if (
        (runtime.bodyRequired !== undefined && typeof runtime.bodyRequired !== "boolean")
        || (
          runtime.resolveAuthorizationTarget !== undefined
          && typeof runtime.resolveAuthorizationTarget !== "function"
        )
      ) {
        invalid();
      }
      if (validatorIds.some((name) => !validators.has(name))) invalid();
      if (
        (route.method !== "GET" && runtime.audit === undefined)
        || (route.method === "GET" && runtime.audit !== undefined)
      ) {
        invalid();
      }
      if (
        runtime.audit !== undefined
        && (
          !record(runtime.audit, new Set(["action", "targetType", "targetIdField"]))
          || typeof runtime.audit.action !== "string"
          || typeof runtime.audit.targetType !== "string"
          || runtime.audit.targetIdField === undefined
        )
      ) {
        invalid();
      }
      const segments = extensionPathSegments(route.path);
      const contract = routeContract(extension, route, runtime, segments);
      routes.push(Object.freeze({
        extensionName: extension.name,
        metadata: route,
        runtime: Object.freeze({
          ...runtime,
          ...(runtime.audit === undefined ? {} : { audit: Object.freeze({
            ...runtime.audit,
            targetIdField: Object.freeze({ ...runtime.audit.targetIdField }),
          }) }),
          validatorNames: validatorIds,
        }),
        definition: publicDefinition(route, runtime),
        segments,
        contract,
        validators: Object.freeze(validatorIds.map((name) => validators.get(name)!)),
      }));
    }

    for (const entity of extension.entities) {
      if (entityNames.has(entity.name)) collision();
      entityNames.add(entity.name);
      entities.push(Object.freeze({
        extensionName: extension.name,
        name: entity.name,
        declaration: entity.declaration,
      }));
    }
    for (const migration of extension.migrations) {
      if (migrationNames.has(migration.name)) collision();
      migrationNames.add(migration.name);
      migrations.push(Object.freeze({
        extensionName: extension.name,
        name: migration.name,
        declaration: migration.declaration,
      }));
    }

    const pageRuntime = runtimeByName(
      registration.administrationPages,
      ["name", "render"],
    );
    requireCompleteNames(extension.administrationNavigation, pageRuntime);
    for (const navigation of extension.administrationNavigation) {
      const page = pageRuntime.get(navigation.name)!;
      if (typeof page.render !== "function") invalid();
      if (navigationPaths.has(navigation.path)) collision();
      navigationPaths.add(navigation.path);
      const capabilityName = capability(navigation.permissionId);
      clientCapabilities[capabilityName] = navigation.permissionId;
      administrationPages.push(Object.freeze({
        extensionName: extension.name,
        name: navigation.name,
        label: navigation.label,
        path: navigation.path,
        permissionId: navigation.permissionId,
        capability: capabilityName,
        render: page.render,
      }));
    }

    for (const provider of entries(registration.providerAdapters)) {
      if (
        !record(provider, new Set(["name", "declaration"]))
        || typeof provider.name !== "string"
        || provider.name.length === 0
        || provider.declaration === undefined
        || provider.declaration === null
      ) {
        invalid();
      }
      if (providerNames.has(provider.name)) collision();
      providerNames.add(provider.name);
      providerAdapters.push(Object.freeze({
        extensionName: extension.name,
        name: provider.name,
        declaration: provider.declaration,
      }));
    }
    for (const effect of extension.postCommitEffects) {
      postCommitEffects.push(Object.freeze({
        extensionName: extension.name,
        name: effect.name,
        eventTypes: effect.eventTypes,
      }));
    }

    const healthRuntime = runtimeByName(
      registration.healthChecks,
      ["name", "check"],
    );
    requireCompleteNames(extension.healthIndicators, healthRuntime);
    for (const indicator of extension.healthIndicators) {
      const check = healthRuntime.get(indicator.name)!.check;
      if (typeof check !== "function") invalid();
      if (healthNames.has(indicator.name)) collision();
      healthNames.add(indicator.name);
      healthChecks.push(Object.freeze({
        extensionName: extension.name,
        name: indicator.name,
        critical: indicator.critical,
        async check(signal?: AbortSignal) {
          return healthResult(await (signal === undefined ? check() : check(signal)));
        },
      }));
    }
  }

  routes.sort((left, right) => (
    staticSegmentCount(right.segments) - staticSegmentCount(left.segments)
  ));
  const registry = Object.freeze<ExtensionRegistry>({
    extensions: Object.freeze(extensions),
    entities: Object.freeze(entities),
    migrations: Object.freeze(migrations),
    administrationPages: Object.freeze(administrationPages),
    clientCapabilities: Object.freeze(clientCapabilities),
    providerAdapters: Object.freeze(providerAdapters),
    postCommitEffects: Object.freeze(postCommitEffects),
    match(path) {
      return Object.freeze(routes.flatMap((compiled) => {
        const parameters = matchPath(compiled, path);
        if (parameters === undefined) return [];
        const { contract } = compiled;
        const match = Object.freeze({
          extensionName: compiled.extensionName,
          operationId: compiled.metadata.operationId,
          method: compiled.metadata.method,
          definition: compiled.definition,
          parameters,
          bodyKeys: contract.bodyKeys,
          bodyRequired: contract.bodyRequired,
          validateBody: contract.validateBody,
          queryKeys: contract.queryKeys,
          numericQueryKeys: contract.numericQueryKeys,
        });
        issuedMatches.set(match, compiled);
        return [match];
      }));
    },
    async invoke(match, input) {
      const compiled = issuedMatches.get(match);
      if (compiled === undefined) invalid();
      const request = Object.freeze({
        parameters: match.parameters,
        query: input.query,
        body: input.body,
      });
      const { contract, definition, runtime, validators } = compiled;
      contract.validateRequest(request);
      let target: PublicAuthorizationTarget;
      try {
        target = runtime.resolveAuthorizationTarget?.(request) ?? Object.freeze({});
      } catch (error) {
        return reviewedError(error, definition);
      }
      const scope = requireCreatedOperationScope(
        await config.authorization.authorize(
          input.context,
          definition,
          target,
        ),
      );
      const context = requireOrganizationContext(input.context);
      if (
        scope.kind !== "ORGANIZATION"
        || scope.organizationId !== context.organizationId
        || scope.requestId !== context.requestId
        || scope.principal.kind !== context.principal.kind
        || (
          scope.principal.kind === "principal"
          && context.principal.kind === "principal"
          && scope.principal.principalId !== context.principal.principalId
        )
      ) {
        invalid();
      }
      const invocation = Object.freeze({
        ...request,
        context,
        operationScope: scope,
        ...(input.idempotencyKey === undefined
          ? {}
          : { idempotencyKey: input.idempotencyKey.normalize("NFC").trim() }),
      });
      const execute = async (transactionContext?: unknown) => {
        try {
          const boundInvocation = transactionContext === undefined
            ? invocation
            : Object.freeze({ ...invocation, transactionContext });
          return contract.validateResult(createApplicationResult(await runtime.handle(boundInvocation)));
        } catch (error) {
          return reviewedError(error, definition);
        }
      };
      if (!definition.mutation) return execute();
      const audit = runtime.audit!;
      const id = request[audit.targetIdField.source][audit.targetIdField.name];
      if (typeof id !== "string" || !auditIdentifier.test(id)) {
        throw new TypeError("The extension audit target identifier is invalid.");
      }
      const run = (bindings: ExtensionMutationBindings) => bindings.mutationExecutor.execute(scope, {
        operationId: definition.operationId,
        definition,
        idempotencyKey: input.idempotencyKey,
        requestValue: request,
        beforeRun: async () => {
          try {
            await runExtensionPreCommitValidators(validators, request.body);
          } catch (error) {
            reviewedError(error, definition);
          }
        },
        run: async () => {
          const auditInput = createAuditAppendInput({
            auditEntryId: randomUUID(),
            action: audit.action,
            target: { type: audit.targetType, id },
            changeSummary: { operationId: definition.operationId },
          });
          const result = await execute(bindings.transactionContext);
          try {
            await bindings.audit.append(context, auditInput);
          } catch (error) {
            throw new Error("The extension mutation could not record its audit entry.", { cause: error });
          }
          return result;
        },
      });
      const result = config.mutationTransaction === undefined
        ? await run({ audit: config.audit, mutationExecutor: config.mutationExecutor, transactionContext: undefined })
        : await config.mutationTransaction(scope, run);
      return contract.validateResult(result);
    },
    healthIndicators: Object.freeze(healthChecks),
    async checkHealth() {
      return Object.freeze(await Promise.all(healthChecks.map(async (indicator) => (
        Object.freeze({
          extensionName: indicator.extensionName,
          name: indicator.name,
          critical: indicator.critical,
          ...await indicator.check(),
        })
      ))));
    },
  });
  registries.add(registry);
  return registry;
}

export function isExtensionRegistry(value: unknown): value is ExtensionRegistry {
  return typeof value === "object"
    && value !== null
    && registries.has(value);
}
