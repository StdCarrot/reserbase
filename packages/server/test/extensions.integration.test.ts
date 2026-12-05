import {
  StableError,
  createApplicationResult,
  createOrganizationOperationScope,
  createStoredIdempotencyOutcome,
  createStoredIdempotencyFailure,
  requireOrganizationContext,
  type AuditAppendInput,
  type ReserbaseRequestContext,
  type TrustedOrganizationContext,
} from "@reserbase/core";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
} from "@reserbase/typeorm";
import { EntitySchema } from "typeorm";
import { describe, expect, test, vi } from "vitest";

import {
  createExtensionRegistry,
  createMemoryRateLimitStore,
  createPublicMutationExecutor,
  createReserbaseServer,
  defineReserbaseExtension,
} from "../src/index.js";

const permissionId = "reserbase.extension.fleet.manage";
const vehicleEntity = new EntitySchema({
  name: "FleetVehicle",
  columns: { id: { type: String, primary: true } },
});
class FleetMigration {
  async up() {}
  async down() {}
}

function extension(
  validate: (value: unknown, signal: AbortSignal) => void | Promise<void>,
  critical = true,
) {
  return defineReserbaseExtension({
    name: "fleet",
    permissions: [{ name: "manage", description: "Manage fleet vehicles" }],
    routes: [
      {
        name: "vehicle.read",
        path: "/vehicles/{vehicleId}",
        method: "GET",
        permission: "manage",
        openApi: {
          parameters: [{
            name: "vehicleId", in: "path", required: true,
            schema: { type: "string", minLength: 1, maxLength: 64 },
          }],
          responses: { "200": {
            description: "Vehicle",
            content: { "application/json": { schema: {
              type: "object",
              additionalProperties: false,
              required: ["vehicleId"],
              properties: { vehicleId: { type: "string" } },
            } } },
          } },
          "x-reserbase-errors": ["AUTHORIZATION_DENIED"],
        },
      },
      {
        name: "vehicle.create",
        path: "/vehicles",
        method: "POST",
        permission: "manage",
        openApi: {
          parameters: [{
            name: "Idempotency-Key", in: "header", required: true,
            schema: { type: "string", minLength: 1, maxLength: 512 },
          }],
          requestBody: {
            required: true,
            content: { "application/json": { schema: {
              type: "object",
              additionalProperties: false,
              required: ["vehicleId", "valid"],
              properties: {
                vehicleId: { type: "string", minLength: 1, maxLength: 64 },
                valid: { type: "boolean" },
              },
            } } },
          },
          responses: { "201": { description: "Vehicle" } },
          "x-reserbase-errors": [
            "AUTHORIZATION_DENIED", "VEHICLE_COMPATIBILITY_REJECTED", "EXTENSION_VALIDATION_TIMEOUT",
          ],
        },
      },
    ],
    entities: [{ name: "vehicle", declaration: vehicleEntity }],
    migrations: [{ name: "vehicle-table", declaration: FleetMigration }],
    preCommitValidators: [{
      name: "vehicle-input",
      timeoutMilliseconds: 20,
      validate,
    }],
    postCommitEffects: [{
      name: "vehicle-created",
      eventTypes: ["fleet.vehicle-created"],
    }],
    administrationNavigation: [{
      name: "vehicles",
      label: "Fleet vehicles",
      path: "/vehicles",
      permission: "manage",
    }],
    healthIndicators: [{ name: "vehicle-store", critical }],
  });
}

function requestContext(request: Request): ReserbaseRequestContext {
  const organizationId = request.headers.get("x-organization-id") ?? undefined;
  const principalId = request.headers.get("x-principal-id");
  return Object.freeze({
    principal: principalId === null
      ? Object.freeze({ kind: "anonymous" as const })
      : Object.freeze({ kind: "principal" as const, principalId }),
    ...(organizationId === undefined ? {} : { organizationId }),
    locale: "en",
    timeZone: "UTC",
    requestId: request.headers.get("x-request-id") ?? "request-extension",
    permissions: Object.freeze([{ permissionId }]),
  });
}

function runtimeFixture(input: Readonly<{
  validate?: (value: unknown, signal: AbortSignal) => void | Promise<void>;
  currentPermission?: () => boolean;
  criticalHealth?: boolean;
  checkHealth?: (signal?: AbortSignal) => Promise<Readonly<{
    status: "available" | "degraded" | "unavailable";
    errorCode?: string;
  }>>;
}> = {}) {
  const validate = vi.fn(input.validate ?? ((value: unknown) => {
    if (
      typeof value !== "object"
      || value === null
      || (value as { valid?: unknown }).valid !== true
    ) {
      throw new StableError(
        "VEHICLE_COMPATIBILITY_REJECTED",
        "The vehicle is not compatible.",
      );
    }
  }));
  const definition = extension(validate, input.criticalHealth);
  const read = vi.fn(async ({ parameters }) => createApplicationResult({
    category: "VALUE",
    payload: { vehicleId: parameters.vehicleId },
  }));
  const create = vi.fn(async ({ body }) => createApplicationResult({
    category: "CREATED",
    payload: { vehicleId: body.vehicleId },
  }));
  const auditAppend = vi.fn(async (
    context: TrustedOrganizationContext,
    auditInput: AuditAppendInput,
  ) => ({
    ...auditInput,
    organizationId: context.organizationId,
    actorPrincipalId: context.principal.kind === "principal"
      ? context.principal.principalId
      : "anonymous",
    requestId: context.requestId,
    timestamp: "2026-07-22T00:00:00.000Z",
  }));
  const replay = vi.fn<() => ReturnType<typeof createStoredIdempotencyOutcome> | undefined>(
    () => undefined,
  );
  const claim = vi.fn(async () => {
    const outcome = replay();
    return outcome === undefined
      ? { state: "STARTED" as const, claimId: "claim-one" }
      : { state: "REPLAY" as const, outcome };
  });
  const complete = vi.fn(async (_scope, _claimId, outcome) => (
    createStoredIdempotencyOutcome(outcome)
  ));
  const abandon = vi.fn(async () => {});
  const fail = vi.fn(async (_scope, _claimId, error: StableError) => (
    createStoredIdempotencyFailure({
      code: error.code,
      message: error.message,
      ...(error.details === undefined ? {} : { details: error.details }),
    })
  ));
  const mutationExecutor = createPublicMutationExecutor({
    idempotency: { claim, complete, fail, abandon },
  });
  const audit = Object.freeze({
    append: auditAppend,
    async list() { return []; },
  });
  const authorization = {
    authorize: vi.fn(async (context: ReserbaseRequestContext, operation: { authorization: { alternatives: readonly { permissionIds: readonly string[] }[] } }) => {
      if (
        context.organizationId !== "organization-one"
        || context.principal.kind !== "principal"
        || input.currentPermission?.() === false
        || !context.permissions.some(({ permissionId: candidate }) => candidate === permissionId)
        || operation.authorization.alternatives.some(({ permissionIds }) => (
          permissionIds.length !== 1 || permissionIds[0] !== permissionId
        ))
      ) {
        throw new StableError("AUTHORIZATION_DENIED", "Denied");
      }
      return createOrganizationOperationScope(requireOrganizationContext(context));
    }),
  };
  const render = vi.fn(() => "fleet-page");
  const health = vi.fn(input.checkHealth ?? (async () => ({ status: "available" as const })));
  const provider = Object.freeze({ kind: "fleet-provider" });
  const registration = {
    extension: definition,
    routes: [
      {
        name: "vehicle.read",
        authorities: [{ kind: "ORGANIZATION" as const, roles: ["ORG_ADMIN" as const] }],
        organizationContextRequired: true,
        idempotencyRequired: false,
        success: "VALUE" as const,
        errorCodes: ["AUTHORIZATION_DENIED"],
        scenarioIds: ["CX-10"],
        handle: read,
      },
      {
        name: "vehicle.create",
        authorities: [{ kind: "ORGANIZATION" as const, roles: ["ORG_ADMIN" as const] }],
        organizationContextRequired: true,
        idempotencyRequired: true,
        success: "CREATED" as const,
        errorCodes: [
          "AUTHORIZATION_DENIED",
          "VEHICLE_COMPATIBILITY_REJECTED",
          "EXTENSION_VALIDATION_TIMEOUT",
        ],
        scenarioIds: ["CX-10"],
        bodyKeys: ["vehicleId", "valid"],
        bodyRequired: true,
        validatorNames: ["vehicle-input"],
        audit: {
          action: "fleet.vehicle.created",
          targetType: "fleet_vehicle",
          targetIdField: { source: "body", name: "vehicleId" },
        },
        handle: create,
      },
    ],
    administrationPages: [{ name: "vehicles", render }],
    healthChecks: [{ name: "vehicle-store", check: health }],
    providerAdapters: [{ name: "fleet-provider", declaration: provider }],
  } as const;
  const registry = createExtensionRegistry({
    registrations: [registration],
    authorization,
    mutationExecutor,
    audit,
  });
  return {
    abandon,
    audit,
    auditAppend,
    authorization,
    claim,
    complete,
    create,
    definition,
    health,
    mutationExecutor,
    provider,
    read,
    registration,
    registry,
    replay,
    render,
    validate,
  };
}

function server(registry: ReturnType<typeof runtimeFixture>["registry"]) {
  return createReserbaseServer({
    core: {
      compatibility: {
        packageName: "@reserbase/core",
        packageVersion: "0.0.0",
      },
      async resolveRequestContext(request) { return requestContext(request); },
      async health() { return { components: [] }; },
      async readiness() { return { components: [] }; },
    },
    dataSource: { isInitialized: true },
    extensionRegistry: registry,
    operationalProbeAccess: "public",
    rateLimit: {
      limit: 100,
      windowSeconds: 60,
      store: createMemoryRateLimitStore(),
    },
  });
}

function extensionRequest(path: string, init: RequestInit = {}) {
  return new Request(`https://example.test/api/reserbase/v1${path}`, {
    ...init,
    headers: {
      accept: "application/json",
      "x-organization-id": "organization-one",
      "x-principal-id": "principal-one",
      ...(init.headers ?? {}),
    },
  });
}

describe("extension runtime registration", () => {
  test.each([
    { critical: false, expectedStatus: 200 },
    { critical: true, expectedStatus: 503 },
  ])("reports an unavailable extension in readiness (required: $critical)", async ({
    critical,
    expectedStatus,
  }) => {
    const fixture = runtimeFixture({
      criticalHealth: critical,
      async checkHealth() { throw new Error("private integration diagnostic"); },
    });
    const response = await server(fixture.registry).handle(new Request(
      "https://example.test/api/reserbase/health/ready",
    ));

    expect(response.status).toBe(expectedStatus);
    const body = await response.text();
    expect(body).toContain("vehicle-store");
    expect(body).not.toContain("private integration diagnostic");
  });

  test.each([
    { critical: false, status: 200, componentStatus: "degraded" },
    { critical: true, status: 503, componentStatus: "unavailable" },
  ])("bounds a stalled readiness integration (required: $critical)", async ({
    critical,
    status,
    componentStatus,
  }) => {
    vi.useFakeTimers();
    try {
      const fixture = runtimeFixture({
        criticalHealth: critical,
        checkHealth() { return new Promise(() => {}); },
      });
      const host = server(fixture.registry);
      const request = () => new Request("https://example.test/api/reserbase/health/ready");
      const pending = host.handle(request());
      await vi.advanceTimersByTimeAsync(2_000);
      const response = await pending;
      expect(response.status).toBe(status);
      await expect(response.json()).resolves.toEqual({
        components: [{
          name: "vehicle-store",
          status: componentStatus,
          errorCode: "INTEGRATION_CHECK_TIMEOUT",
        }],
      });
      expect((await host.handle(request())).status).toBe(status);
      expect(fixture.health).toHaveBeenCalledTimes(1);
      expect(fixture.health.mock.calls[0]?.[0]?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  test("dispatches a namespaced route through current authorization and organization context", async () => {
    let currentPermission = true;
    const fixture = runtimeFixture({ currentPermission: () => currentPermission });
    const instance = server(fixture.registry);

    const response = await instance.handle(extensionRequest(
      "/extensions/fleet/vehicles/vehicle-one",
    ));
    expect({
      status: response.status,
      body: await response.json(),
    }).toEqual({
      status: 200,
      body: { vehicleId: "vehicle-one" },
    });
    expect(fixture.read).toHaveBeenCalledWith(expect.objectContaining({
      context: expect.objectContaining({ organizationId: "organization-one" }),
      parameters: { vehicleId: "vehicle-one" },
    }));

    currentPermission = false;
    const denied = await instance.handle(extensionRequest(
      "/extensions/fleet/vehicles/vehicle-one",
    ));
    expect(denied.status).toBe(404);
    await expect(denied.json()).resolves.toMatchObject({
      code: "AUTHORIZATION_DENIED",
    });

    const crossOrganization = await instance.handle(extensionRequest(
      "/extensions/fleet/vehicles/vehicle-one",
      { headers: { "x-organization-id": "organization-two" } },
    ));
    expect(crossOrganization.status).toBe(404);
  });

  test("uses the published schema to reject a request before claiming its operation", async () => {
    const fixture = runtimeFixture();
    const response = await server(fixture.registry).handle(extensionRequest(
      "/extensions/fleet/vehicles",
      {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "vehicle-one" },
        body: JSON.stringify({ valid: true }),
      },
    ));
    expect(response.status).toBe(400);
    expect(fixture.claim).not.toHaveBeenCalled();
  });

  test("replays a completed operation after its mutable eligibility changes", async () => {
    let eligible = true;
    const fixture = runtimeFixture({
      validate() {
        if (!eligible) throw new StableError("VEHICLE_COMPATIBILITY_REJECTED", "Unavailable");
      },
    });
    const instance = server(fixture.registry);
    const request = () => extensionRequest("/extensions/fleet/vehicles", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "vehicle-one" },
      body: JSON.stringify({ vehicleId: "vehicle-one", valid: true }),
    });
    expect((await instance.handle(request())).status).toBe(201);
    fixture.replay.mockReturnValue(createStoredIdempotencyOutcome({
      category: "CREATED", payload: { vehicleId: "vehicle-one" },
    }));
    eligible = false;
    const replayed = await instance.handle(request());
    expect(replayed.status).toBe(201);
    await expect(replayed.json()).resolves.toEqual({ vehicleId: "vehicle-one" });
    expect(fixture.auditAppend).toHaveBeenCalledTimes(1);
  });

  test("returns the published extension error code with a fixed public message", async () => {
    const fixture = runtimeFixture({
      validate() {
        throw new StableError("VEHICLE_COMPATIBILITY_REJECTED", "Fleet eligibility check");
      },
    });
    const response = await server(fixture.registry).handle(extensionRequest(
      "/extensions/fleet/vehicles",
      {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "vehicle-eligibility" },
        body: JSON.stringify({ vehicleId: "vehicle-one", valid: true }),
      },
    ));
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      code: "VEHICLE_COMPATIBILITY_REJECTED",
      message: "The extension could not complete the operation.",
      requestId: "request-extension",
    });
  });

  test("enforces the declared response shape before returning an extension result", async () => {
    const fixture = runtimeFixture();
    fixture.read.mockResolvedValueOnce(createApplicationResult({
      category: "VALUE", payload: { vehicleId: 1 },
    }));
    const response = await server(fixture.registry).handle(extensionRequest(
      "/extensions/fleet/vehicles/vehicle%2Done",
    ));
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({ code: "INTERNAL_ERROR" });
  });

  test("validates new execution after the idempotency claim and records one audit result", async () => {
    const fixture = runtimeFixture();
    const instance = server(fixture.registry);
    const invalid = await instance.handle(extensionRequest(
      "/extensions/fleet/vehicles",
      {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "vehicle-one" },
        body: JSON.stringify({ vehicleId: "vehicle-one", valid: false }),
      },
    ));

    expect({
      status: invalid.status,
      body: await invalid.json(),
    }).toEqual({
      status: 422,
      body: expect.objectContaining({ code: "VEHICLE_COMPATIBILITY_REJECTED" }),
    });
    expect(fixture.claim).toHaveBeenCalledTimes(1);
    expect(fixture.abandon).toHaveBeenCalledTimes(1);
    expect(fixture.create).not.toHaveBeenCalled();
    expect(fixture.auditAppend).not.toHaveBeenCalled();

    const valid = await instance.handle(extensionRequest(
      "/extensions/fleet/vehicles",
      {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "vehicle-one" },
        body: JSON.stringify({ vehicleId: "vehicle-one", valid: true }),
      },
    ));
    expect(valid.status).toBe(201);
    await expect(valid.json()).resolves.toEqual({ vehicleId: "vehicle-one" });
    expect(fixture.claim).toHaveBeenCalledTimes(2);
    expect(fixture.complete).toHaveBeenCalledOnce();
    expect(fixture.create).toHaveBeenCalledOnce();
    expect(fixture.auditAppend).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: "organization-one" }),
      expect.objectContaining({
        action: "fleet.vehicle.created",
        target: { type: "fleet_vehicle", id: "vehicle-one" },
      }),
    );
  });

  test("bounds validator execution without leaving mutation fragments", async () => {
    let signal: AbortSignal | undefined;
    const fixture = runtimeFixture({ validate: (_input, suppliedSignal) => {
      signal = suppliedSignal;
      return new Promise(() => {});
    } });
    const response = await server(fixture.registry).handle(extensionRequest(
      "/extensions/fleet/vehicles",
      {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "timeout" },
        body: JSON.stringify({ vehicleId: "vehicle-one", valid: true }),
      },
    ));

    expect({
      status: response.status,
      body: await response.json(),
    }).toEqual({
      status: 422,
      body: expect.objectContaining({ code: "EXTENSION_VALIDATION_TIMEOUT" }),
    });
    expect(fixture.claim).toHaveBeenCalledOnce();
    expect(fixture.abandon).toHaveBeenCalledOnce();
    expect(fixture.create).not.toHaveBeenCalled();
    expect(fixture.auditAppend).not.toHaveBeenCalled();
    expect(signal?.aborted).toBe(true);
  });

  test("exposes frozen persistence, administration, provider, effect, and health metadata", async () => {
    const fixture = runtimeFixture();
    expect(fixture.registry.extensions).toEqual([fixture.definition]);
    expect(fixture.registry.entities).toEqual([{
      extensionName: "fleet", name: "vehicle", declaration: vehicleEntity,
    }]);
    expect(fixture.registry.migrations).toEqual([{
      extensionName: "fleet", name: "vehicle-table", declaration: FleetMigration,
    }]);
    expect(fixture.registry.administrationPages).toEqual([
      expect.objectContaining({
        extensionName: "fleet",
        name: "vehicles",
        path: "/extensions/fleet/vehicles",
        permissionId,
        render: fixture.render,
      }),
    ]);
    expect(Object.values(fixture.registry.clientCapabilities)).toEqual([permissionId]);
    expect(fixture.registry.providerAdapters).toEqual([{
      extensionName: "fleet", name: "fleet-provider", declaration: fixture.provider,
    }]);
    expect(fixture.registry.postCommitEffects).toEqual([{
      extensionName: "fleet",
      name: "vehicle-created",
      eventTypes: ["fleet.vehicle-created"],
    }]);
    await expect(fixture.registry.checkHealth()).resolves.toEqual([{
      extensionName: "fleet",
      name: "vehicle-store",
      critical: true,
      status: "available",
    }]);
    expect(Object.isFrozen(fixture.registry)).toBe(true);
  });

  test("rejects forged, duplicate, incomplete, and colliding runtime registrations", () => {
    const fixture = runtimeFixture();
    expect(() => createExtensionRegistry({
      registrations: [fixture.registration, fixture.registration],
      authorization: fixture.authorization,
      mutationExecutor: createPublicMutationExecutor({
        idempotency: {
          async claim() { return { state: "STARTED", claimId: "claim" }; },
          async complete(_scope, _claimId, outcome) {
            return createStoredIdempotencyOutcome(outcome);
          },
          async fail(_scope, _claimId, error) {
            return createStoredIdempotencyFailure({
              code: error.code,
              message: error.message,
              ...(error.details === undefined ? {} : { details: error.details }),
            });
          },
        },
      }),
      audit: { async append(context, auditInput) {
        return {
          ...auditInput,
          organizationId: context.organizationId,
          actorPrincipalId: context.principal.kind === "principal"
            ? context.principal.principalId
            : "anonymous",
          requestId: context.requestId,
          timestamp: "2026-07-22T00:00:00.000Z",
        };
      }, async list() { return []; } },
    })).toThrowError(new TypeError("Extension runtime registration has a collision"));
    expect(() => createExtensionRegistry({
      registrations: [{ ...fixture.registration, extension: { ...fixture.definition } }],
      authorization: fixture.authorization,
      mutationExecutor: createPublicMutationExecutor({
        idempotency: {
          async claim() { return { state: "STARTED", claimId: "claim" }; },
          async complete(_scope, _claimId, outcome) {
            return createStoredIdempotencyOutcome(outcome);
          },
          async fail(_scope, _claimId, error) {
            return createStoredIdempotencyFailure({
              code: error.code,
              message: error.message,
              ...(error.details === undefined ? {} : { details: error.details }),
            });
          },
        },
      }),
      audit: { async append(
        context: TrustedOrganizationContext,
        auditInput: AuditAppendInput,
      ) {
        return {
          ...auditInput,
          organizationId: context.organizationId,
          actorPrincipalId: context.principal.kind === "principal"
            ? context.principal.principalId
            : "anonymous",
          requestId: context.requestId,
          timestamp: "2026-07-22T00:00:00.000Z",
        };
      }, async list() { return []; } },
    } as never)).toThrowError(new TypeError("Extension runtime registration is invalid"));
  });

  test("rejects an external effect handler from the pre-commit route boundary", () => {
    const fixture = runtimeFixture();
    const externalEffect = vi.fn();
    expect(() => createExtensionRegistry({
      registrations: [{
        ...fixture.registration,
        routes: fixture.registration.routes.map((route, index) => (
          index === 0 ? route : { ...route, externalEffect }
        )),
      }],
      authorization: fixture.authorization,
      mutationExecutor: fixture.mutationExecutor,
      audit: fixture.audit,
    } as never)).toThrowError(new TypeError("Extension runtime registration is invalid"));
    expect(externalEffect).not.toHaveBeenCalled();
  });

  test("adds resolved extension entities and migrations to one DataSource configuration", () => {
    const namespace = createDatabaseNamespace({
      dialect: "sqlite",
      tablePrefix: "extension_runtime_",
    });
    const configuration = createReserbaseDataSourceConfiguration(namespace, {
      extensionEntities: [vehicleEntity],
      extensionMigrations: [FleetMigration],
    });

    expect(configuration.entities.at(-1)).toBe(vehicleEntity);
    expect(configuration.migrations.at(-1)).toBe(FleetMigration);
    expect(Object.isFrozen(configuration.entities)).toBe(true);
    expect(Object.isFrozen(configuration.migrations)).toBe(true);
    expect(configuration.migrationsTransactionMode).toBe("all");
  });
});
