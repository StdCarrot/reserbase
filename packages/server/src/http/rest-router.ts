import { markDiagnosticOperation, recordDiagnosticError } from "../diagnostics/request.js";
import { acceptsBrowserMutation, type ReserbaseInstance, type ReserbaseRequestContext } from "@reserbase/core";

import type {
  AuthorizedCoreOperationServices,
  PublicOperationResult,
} from "../operations/core-operation-services.js";
import { isOneTimeSecretIssuance } from "../operations/one-time-secret-result.js";
import type {
  ExtensionRegistry,
  ExtensionRouteMatch,
} from "../extensions/extension-registry.js";
import {
  CORE_OPERATION_CATALOG,
  type PublicOperationDefinition,
} from "../operations/core-operation-catalog.js";
import { canonicalMountPath } from "../canonical-mount-path.js";
import type { PublicMountPaths } from "../public-mount-paths.js";
import { apiErrorFromUnknown, HttpBoundaryError } from "./api-error.js";
import {
  CORE_ROUTES,
  coreRouteArguments,
  coreRouteAuthorizationTarget,
  type CoreRouteDefinition,
  type CoreRouteMethod,
} from "./core-routes.js";
import {
  hashRateLimitKey,
  resolveRateLimitConfig,
  type ResolvedRateLimitConfig,
  type RateLimitResult,
} from "./rate-limit.js";
import {
  decodePathParameter,
  MAXIMUM_IDEMPOTENCY_KEY_LENGTH,
  readJsonObject,
  readQuery,
  requestIdentifier,
  requireJsonResponseAccepted,
} from "./request-schema.js";

export interface CorsConfig {
  readonly allowedOrigins?: readonly string[];
}

export interface ResolvedCorsConfig {
  readonly allowedOrigins: readonly string[];
}

const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

function canonicalOrigin(value: string) {
  const url = new URL(value);
  if (
    url.origin !== value
    || (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1")
  ) {
    throw new TypeError("CORS origin is invalid.");
  }
  return value;
}

export function resolveCorsConfig(input: CorsConfig | undefined): ResolvedCorsConfig {
  if (input !== undefined && (typeof input !== "object" || input === null)) {
    throw new TypeError("CORS configuration is invalid.");
  }
  const values = input?.allowedOrigins ?? [];
  if (!Array.isArray(values) || values.some((value) => typeof value !== "string")) {
    throw new TypeError("CORS configuration is invalid.");
  }
  const origins = values.map(canonicalOrigin);
  if (new Set(origins).size !== origins.length) {
    throw new TypeError("CORS configuration contains a duplicate origin.");
  }
  return Object.freeze({ allowedOrigins: Object.freeze(origins) });
}

type CompiledRoute = Readonly<{
  definition: CoreRouteDefinition;
  segments: readonly string[];
  staticSegmentCount: number;
}>;

const compiledRoutes = Object.freeze(CORE_ROUTES.map((definition) => {
  const segments = Object.freeze(definition.path.slice(1).split("/"));
  return Object.freeze({
    definition,
    segments,
    staticSegmentCount: segments.filter((segment) => !segment.startsWith(":"))
      .length,
  });
}).sort((left, right) => (
  right.staticSegmentCount - left.staticSegmentCount
)));

const definitionsById = new Map(CORE_OPERATION_CATALOG.map((definition) => (
  [definition.operationId, definition]
)));

function matchRoutePath(route: CompiledRoute, pathname: string) {
  const supplied = pathname === "/" ? [] : pathname.slice(1).split("/");
  if (supplied.length !== route.segments.length || route.segments.some(
    (segment, index) => !segment.startsWith(":") && segment !== supplied[index],
  )) return undefined;
  const parameters: Record<string, string> = {};
  for (let index = 0; index < route.segments.length; index += 1) {
    const expected = route.segments[index]!;
    const actual = supplied[index]!;
    if (expected.startsWith(":")) {
      parameters[expected.slice(1)] = decodePathParameter(actual);
    }
  }
  return Object.freeze(parameters);
}

function matches(pathname: string, routes: readonly CompiledRoute[]) {
  return routes.flatMap((route) => {
    const parameters = matchRoutePath(route, pathname);
    return parameters === undefined ? [] : [{ route, parameters }];
  });
}

function methodsFor(matches_: ReturnType<typeof matches>) {
  const methods = new Set<CoreRouteMethod>();
  for (const { route } of matches_) methods.add(route.definition.method);
  return [...methods].sort((left, right) => (
    ["GET", "POST", "PUT", "PATCH", "DELETE"].indexOf(left)
      - ["GET", "POST", "PUT", "PATCH", "DELETE"].indexOf(right)
  ));
}

function extensionMethodsFor(matches_: readonly ExtensionRouteMatch[]) {
  return matches_.map(({ method }) => method);
}

function orderedMethods(methods: readonly string[]) {
  return [...new Set(methods)].sort((left, right) => (
    ["GET", "POST", "PUT", "PATCH", "DELETE"].indexOf(left)
      - ["GET", "POST", "PUT", "PATCH", "DELETE"].indexOf(right)
  ));
}

function requestPath(url: URL, apiPath: string) {
  if (url.pathname === apiPath) return "/";
  if (!url.pathname.startsWith(`${apiPath}/`)) return undefined;
  return url.pathname.slice(apiPath.length);
}

function corsOrigin(request: Request, config: ResolvedCorsConfig) {
  const origin = request.headers.get("origin");
  if (origin === null) return undefined;
  if (origin === new URL(request.url).origin || config.allowedOrigins.includes(origin)) {
    return origin;
  }
  throw new HttpBoundaryError(
    "CORS_ORIGIN_DENIED",
    "The request origin is not allowed.",
    403,
  );
}

function appendVary(headers: Headers, value: string) {
  const values = new Set((headers.get("vary") ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean));
  values.add(value);
  headers.set("vary", [...values].join(", "));
}

function applyCors(headers: Headers, origin: string | undefined) {
  if (origin === undefined) return;
  headers.set("access-control-allow-origin", origin);
  headers.set("access-control-allow-credentials", "true");
  appendVary(headers, "Origin");
}

function commonHeaders(
  requestId: string,
  origin?: string,
  rateLimit?: RateLimitResult,
) {
  const headers = new Headers({
    "cache-control": "no-store",
    "x-request-id": requestId,
  });
  applyCors(headers, origin);
  if (rateLimit !== undefined) {
    headers.set("x-ratelimit-limit", String(rateLimit.limit));
    headers.set("x-ratelimit-remaining", String(rateLimit.remaining));
    headers.set("x-ratelimit-reset", rateLimit.resetAt);
  }
  return headers;
}

function jsonResponse(
  body: unknown,
  status: number,
  headers: Headers,
) {
  headers.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(body), { status, headers });
}

function errorResponse(
  error: unknown,
  requestId: string,
  origin?: string,
  rateLimit?: RateLimitResult,
  head = false,
) {
  const mapped = apiErrorFromUnknown(error, requestId);
  recordDiagnosticError(mapped.body.code);
  const headers = commonHeaders(requestId, origin, rateLimit);
  for (const [key, value] of Object.entries(mapped.headers ?? {})) {
    headers.set(key, value);
  }
  headers.set("content-type", "application/json; charset=utf-8");
  return head
    ? new Response(null, { status: mapped.status, headers })
    : jsonResponse(mapped.body, mapped.status, headers);
}

function endpointNotFound() {
  return new HttpBoundaryError("NOT_FOUND", "The requested endpoint was not found.", 404);
}

export function unmatchedEndpointResponse(request: Request) {
  return errorResponse(
    endpointNotFound(), requestIdentifier(request), undefined, undefined, request.method === "HEAD",
  );
}

function successResponse(
  result: PublicOperationResult,
  operation: PublicOperationDefinition,
  request: Request,
  requestId: string,
  origin: string | undefined,
  rateLimit: RateLimitResult,
  idempotencyKey: string | undefined,
) {
  if (isOneTimeSecretIssuance(result)) {
    const headers = commonHeaders(requestId, origin, rateLimit);
    headers.set("cache-control", "no-store");
    const status = operation.success === "CREATED" ? 201 : 200;
    return request.method === "HEAD"
      ? new Response(null, { status, headers })
      : jsonResponse(result, status, headers);
  }
  const status = result.category === "VALUE"
    ? 200
    : result.category === "CREATED"
      ? 201
      : result.category === "ACCEPTED"
        ? 202
        : 204;
  const headers = commonHeaders(requestId, origin, rateLimit);
  if (idempotencyKey !== undefined) headers.set("idempotency-key", idempotencyKey);
  if (request.method === "HEAD" && status !== 204) {
    headers.set("content-type", "application/json; charset=utf-8");
  }
  if (request.method === "HEAD" || status === 204) {
    return new Response(null, { status, headers });
  }
  return jsonResponse(result.payload, status, headers);
}

function readIdempotencyKey(
  request: Request,
  operation: PublicOperationDefinition,
) {
  const supplied = request.headers.get("idempotency-key");
  if (
    supplied !== null
    && operation.resultPolicy === "ONE_TIME_SECRET"
  ) {
    throw new HttpBoundaryError(
      "IDEMPOTENCY_NOT_SUPPORTED",
      "One-time secret issuance does not support an Idempotency-Key header.",
      400,
    );
  }
  if (supplied === null) {
    if (operation.idempotencyRequired) {
      throw new HttpBoundaryError(
        "IDEMPOTENCY_KEY_REQUIRED",
        "The Idempotency-Key header is required for this operation.",
        400,
      );
    }
    return undefined;
  }
  if (
    !operation.mutation
    || supplied.trim().length === 0
    || Array.from(supplied).length > MAXIMUM_IDEMPOTENCY_KEY_LENGTH
  ) {
    throw new HttpBoundaryError(
      "IDEMPOTENCY_KEY_INVALID",
      "The Idempotency-Key header is invalid for this operation.",
      400,
    );
  }
  return supplied;
}

export interface RestRouterConfig {
  readonly core: Pick<ReserbaseInstance, "resolveRequestContext">;
  readonly operations?: Partial<AuthorizedCoreOperationServices>;
  readonly extensionRegistry?: ExtensionRegistry;
  readonly publicMountPaths: PublicMountPaths;
  readonly cors: ResolvedCorsConfig;
  readonly rateLimit: ResolvedRateLimitConfig & { readonly store: NonNullable<ResolvedRateLimitConfig["store"]> };
  readonly contextPolicy?: RestContextPolicy;
  readonly initializeDataSource: () => Promise<void>;
}

export interface RestContextPolicy {
  readonly check?: (request: Request, context: ReserbaseRequestContext) => void | Promise<void>;
  readonly read?: Readonly<{
    path: string;
    result(context: ReserbaseRequestContext): unknown;
  }>;
}

export interface RestRouter {
  handle(request: Request): Promise<Response | null>;
}

async function limited(
  config: RestRouterConfig,
  request: Request,
  context: ReserbaseRequestContext,
  contextReadPath?: string,
) {
  const contextKey = hashRateLimitKey(await config.rateLimit.key(request, context));
  return config.rateLimit.store.consume({
    bucketKey: contextReadPath === undefined
      ? contextKey
      : hashRateLimitKey(`rest-context-read:${contextReadPath}:${contextKey}`),
    limit: config.rateLimit.limit,
    windowSeconds: config.rateLimit.windowSeconds,
  });
}

function requireRateLimitAllowance(result: RateLimitResult) {
  if (result.allowed) return;
  const seconds = Math.max(1, Math.ceil((Date.parse(result.resetAt) - Date.now()) / 1_000));
  throw new HttpBoundaryError(
    "RATE_LIMITED",
    "The request rate limit has been reached.",
    429,
    { headers: { "retry-after": String(seconds) } },
  );
}

export function createRestRouter(config: RestRouterConfig): RestRouter {
  const admission = config.rateLimit.admission ?? resolveRateLimitConfig(undefined).admission;
  const enabledRoutes = compiledRoutes.filter(({ definition }) => (
    Object.hasOwn(config.operations ?? {}, definition.operationId)
  ));
  const contextRead = config.contextPolicy?.read;
  if (contextRead !== undefined && (
    matches(canonicalMountPath(contextRead.path), enabledRoutes).length !== 0
    || (config.extensionRegistry?.match(contextRead.path).length ?? 0) !== 0
  )) {
    throw new TypeError("The REST context read path collides with an operation.");
  }
  return Object.freeze<RestRouter>({
    async handle(request: Request) {
      const url = new URL(request.url);
      const path = requestPath(url, config.publicMountPaths.apiPath);
      if (path === undefined) return null;
      markDiagnosticOperation("rest");
      let requestId = requestIdentifier(request);
      let origin: string | undefined;
      let rateLimit: RateLimitResult | undefined;
      try {
        origin = corsOrigin(request, config.cors);
        const pathMatches = matches(path, enabledRoutes);
        const extensionMatches = config.extensionRegistry?.match(path) ?? [];
        const readContext = request.method === "GET" && path === contextRead?.path;
        if (!readContext && pathMatches.length === 0 && extensionMatches.length === 0) {
          throw endpointNotFound();
        }
        const allowedMethods = orderedMethods([
          ...methodsFor(pathMatches),
          ...extensionMethodsFor(extensionMatches),
        ]);
        const supportsHead = allowedMethods.includes("GET");
        const isHead = request.method === "HEAD" && supportsHead;
        const allow = [...allowedMethods, ...(supportsHead ? ["HEAD"] : []), "OPTIONS"].join(", ");
        if (request.method === "OPTIONS") {
          const headers = commonHeaders(requestId, origin);
          headers.set("allow", allow);
          headers.set(
            "access-control-allow-methods",
            allow,
          );
          headers.set(
            "access-control-allow-headers",
            "authorization, content-type, idempotency-key, x-organization-id, x-request-id",
          );
          headers.set("access-control-max-age", "600");
          return new Response(null, { status: 204, headers });
        }
        if (!HTTP_METHODS.has(request.method) && !isHead) {
          throw new HttpBoundaryError(
            "METHOD_NOT_ALLOWED",
            "The request method is not supported for this endpoint.",
            405,
            { headers: { allow: allow } },
          );
        }
        const selected = pathMatches.find(({ route }) => (
          route.definition.method === (isHead ? "GET" : request.method)
        ));
        const selectedExtension = extensionMatches.find(({ method }) => (
          method === (isHead ? "GET" : request.method)
        ));
        if (!readContext && selected === undefined && selectedExtension === undefined) {
          throw new HttpBoundaryError(
            "METHOD_NOT_ALLOWED",
            "The request method is not supported for this endpoint.",
            405,
            { headers: { allow: allow } },
          );
        }
        if (selectedExtension !== undefined) {
          markDiagnosticOperation("extension");
        } else if (selected !== undefined) {
          markDiagnosticOperation(selected.route.definition.operationId);
        }
        if (!acceptsBrowserMutation(request)) {
          throw new HttpBoundaryError(
            "CSRF_VALIDATION_FAILED",
            "The cookie-authenticated mutation failed origin or CSRF validation.",
            403,
          );
        }
        requireJsonResponseAccepted(request);
        rateLimit = await admission.store.consume({
          bucketKey: hashRateLimitKey(`rest-admission:${await admission.key(request)}`),
          limit: admission.limit,
          windowSeconds: admission.windowSeconds,
        });
        requireRateLimitAllowance(rateLimit);
        rateLimit = undefined;
        const context = await config.core.resolveRequestContext(request);
        requestId = context.requestId;
        await config.initializeDataSource();
        rateLimit = await limited(config, request, context, readContext ? contextRead.path : undefined);
        requireRateLimitAllowance(rateLimit);
        if (readContext) {
          return jsonResponse(await contextRead.result(context), 200, commonHeaders(requestId, origin, rateLimit));
        }
        await config.contextPolicy?.check?.(request, context);
        const operation = selected === undefined
          ? selectedExtension?.definition
          : definitionsById.get(selected.route.definition.operationId);
        if (operation === undefined) {
          throw new TypeError("The REST operation is not defined.");
        }
        const query = readQuery(
          url,
          selected === undefined
            ? selectedExtension?.queryKeys ?? []
            : selected.route.definition.queryKeys,
          selected === undefined
            ? selectedExtension?.numericQueryKeys ?? []
            : selected.route.definition.numericQueryKeys,
          selectedExtension !== undefined,
        );
        for (const name of selected?.route.definition.requiredQueryKeys ?? []) {
          if (query[name] === undefined || query[name] === "") {
            throw new TypeError(`Query field ${name} is required.`);
          }
        }
        const selectedMethod = selected === undefined
          ? selectedExtension!.method
          : selected.route.definition.method;
        const body = selectedMethod === "GET"
          ? Object.freeze({})
          : await readJsonObject(
              request,
              selected === undefined
                ? selectedExtension!.bodyKeys
                : selected.route.definition.bodyKeys,
              selected === undefined
                ? selectedExtension!.bodyRequired
                : selected.route.definition.bodyRequired,
              selected === undefined
                ? selectedExtension!.validateBody
                : undefined,
            );
        const idempotencyKey = readIdempotencyKey(request, operation);
        let result: PublicOperationResult;
        if (selectedExtension !== undefined) {
          result = await config.extensionRegistry!.invoke(selectedExtension, {
            context,
            body,
            query,
            ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
          });
        } else {
          const argumentInput = Object.freeze({
            body,
            context,
            idempotencyKey,
            parameters: selected!.parameters,
            query,
          });
          const arguments_ = coreRouteArguments(
            selected!.route.definition,
            argumentInput,
          );
          const target = coreRouteAuthorizationTarget(
            selected!.route.definition,
            argumentInput,
            arguments_,
          );
          result = await config.operations![selected!.route.definition.operationId]!({
            context,
            target,
            ...(arguments_.length === 0 ? {} : { arguments: arguments_ }),
          });
        }
        return successResponse(
          result,
          operation,
          request,
          requestId,
          origin,
          rateLimit,
          idempotencyKey,
        );
      } catch (error) {
        return errorResponse(error, requestId, origin, rateLimit, request.method === "HEAD");
      }
    },
  });
}
