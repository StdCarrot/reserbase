import { createHash, randomUUID } from "node:crypto";
import { types as utilTypes } from "node:util";

import {
  createApplicationResult,
  createAuditAppendInput,
  requireCreatedOperationScope,
  requireOrganizationContext,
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
import type { PublicJsonSchema } from "../http/request-schema.js";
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
    targetId: (input: ExtensionRouteRequest) => string;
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
}

export interface ExtensionRouteMatch {
  readonly extensionName: string;
  readonly operationId: string;
  readonly method: ReserbaseExtension["routes"][number]["method"];
  readonly definition: PublicOperationDefinition;
  readonly parameters: Readonly<Record<string, string>>;
  readonly bodyKeys: readonly string[];
  readonly bodySchemas: Readonly<Record<string, PublicJsonSchema>>;
  readonly bodyRequired: boolean;
  readonly queryKeys: readonly string[];
  readonly numericQueryKeys: readonly string[];
}

interface InternalExtensionRouteMatch extends ExtensionRouteMatch {
  readonly compiled: CompiledExtensionRoute;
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

function compiledPath(path: string) {
  return Object.freeze(path.slice(1).split("/"));
}

function decodeSegment(value: string) {
  if (/%2f|%5c/i.test(value)) invalid();
  const decoded = decodeURIComponent(value);
  if (decoded.length === 0 || decoded === "." || decoded === "..") invalid();
  return decoded;
}

function matchPath(route: CompiledExtensionRoute, path: string) {
  const supplied = path === "/" ? [] : path.slice(1).split("/");
  if (supplied.length !== route.segments.length) return undefined;
  const parameters: Record<string, string> = {};
  for (let index = 0; index < route.segments.length; index += 1) {
    const expected = route.segments[index]!;
    const actual = supplied[index]!;
    if (expected.startsWith("{") && expected.endsWith("}")) {
      parameters[expected.slice(1, -1)] = decodeSegment(actual);
    } else if (expected !== actual) {
      return undefined;
    }
  }
  return Object.freeze(parameters);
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
}>): ExtensionRegistry {
  if (
    !record(config, new Set([
      "registrations",
      "authorization",
      "mutationExecutor",
      "audit",
    ]))
    || typeof config.authorization?.authorize !== "function"
    || typeof config.mutationExecutor?.execute !== "function"
    || typeof config.audit?.append !== "function"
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
          !record(runtime.audit, new Set(["action", "targetType", "targetId"]))
          || typeof runtime.audit.action !== "string"
          || typeof runtime.audit.targetType !== "string"
          || typeof runtime.audit.targetId !== "function"
        )
      ) {
        invalid();
      }
      routes.push(Object.freeze({
        extensionName: extension.name,
        metadata: route,
        runtime: Object.freeze({
          ...runtime,
          bodyKeys: strings(runtime.bodyKeys),
          queryKeys: strings(runtime.queryKeys),
          numericQueryKeys: strings(runtime.numericQueryKeys),
          validatorNames: validatorIds,
        }),
        definition: publicDefinition(route, runtime),
        segments: compiledPath(route.path),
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
    right.segments.filter((segment) => !segment.startsWith("{")).length
      - left.segments.filter((segment) => !segment.startsWith("{")).length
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
        const runtime = compiled.runtime;
        const bodyKeys = runtime.bodyKeys ?? Object.freeze([]);
        return [Object.freeze({
          extensionName: compiled.extensionName,
          operationId: compiled.metadata.operationId,
          method: compiled.metadata.method,
          definition: compiled.definition,
          parameters,
          bodyKeys,
          bodySchemas: Object.freeze(Object.fromEntries(bodyKeys.map((key) => (
            [key, Object.freeze({})]
          )))),
          bodyRequired: runtime.bodyRequired === true,
          queryKeys: runtime.queryKeys ?? Object.freeze([]),
          numericQueryKeys: runtime.numericQueryKeys ?? Object.freeze([]),
          compiled,
        }) as InternalExtensionRouteMatch];
      }));
    },
    async invoke(suppliedMatch, input) {
      const match = suppliedMatch as InternalExtensionRouteMatch;
      if (!routes.includes(match.compiled)) invalid();
      const request = Object.freeze({
        parameters: match.parameters,
        query: input.query,
        body: input.body,
      });
      const target = match.compiled.runtime.resolveAuthorizationTarget?.(request)
        ?? Object.freeze({});
      const scope = requireCreatedOperationScope(
        await config.authorization.authorize(
          input.context,
          match.definition,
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
          : { idempotencyKey: input.idempotencyKey }),
      });
      if (match.definition.mutation) {
        await runExtensionPreCommitValidators(
          match.compiled.validators,
          input.body,
        );
        const audit = match.compiled.runtime.audit!;
        const auditInput = createAuditAppendInput({
          auditEntryId: randomUUID(),
          action: audit.action,
          target: {
            type: audit.targetType,
            id: audit.targetId(request),
          },
          changeSummary: { operationId: match.definition.operationId },
        });
        return config.mutationExecutor.execute(scope, {
          operationId: match.definition.operationId,
          definition: match.definition,
          idempotencyKey: input.idempotencyKey,
          requestValue: request,
          run: async () => {
            const result = createApplicationResult(
              await match.compiled.runtime.handle(invocation),
            );
            await config.audit.append(context, auditInput);
            return result;
          },
        });
      }
      return createApplicationResult(
        await match.compiled.runtime.handle(invocation),
      );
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
