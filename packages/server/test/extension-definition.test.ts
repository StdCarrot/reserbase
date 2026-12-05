import { describe, expect, test, vi } from "vitest";

import {
  composeExtensionOpenApi,
  defineReserbaseExtension,
} from "../src/index.js";
import { CORE_OPENAPI_FRAGMENT } from "./fixtures/core-openapi-fragment.js";

function extensionInput() {
  const entity = Object.freeze({ kind: "vehicle-entity" });
  const migration = Object.freeze({ kind: "vehicle-migration" });
  const validate = vi.fn(() => undefined);
  const input = {
    name: "vehicle-service",
    permissions: [{ name: "manage", description: "Manage vehicle facts" }],
    routes: [{
      name: "vehicle.read",
      path: "/vehicles/{vehicleId}",
      method: "GET" as const,
      permission: "manage",
      openApi: {
        summary: "Read one vehicle",
        responses: { "200": { description: "Vehicle" } },
      },
    }],
    schemas: [{
      name: "Vehicle",
      schema: {
        type: "object",
        properties: { vehicleId: { type: "string" } },
      },
    }],
    entities: [{ name: "vehicle", declaration: entity }],
    migrations: [{ name: "vehicle-table", declaration: migration }],
    preCommitValidators: [{
      name: "vehicle-compatibility",
      timeoutMilliseconds: 250,
      validate,
    }],
    postCommitEffects: [{
      name: "vehicle-linked",
      eventTypes: ["booking.created"],
    }],
    administrationNavigation: [{
      name: "vehicles",
      label: "Vehicles",
      path: "/vehicles",
      permission: "manage",
    }],
    healthIndicators: [{
      name: "vehicle-store",
      critical: true,
    }],
  };
  return { entity, input, migration, validate };
}

describe("extension definition", () => {
  test("rejects conflicting templates with equal precedence", () => {
    const { input } = extensionInput();
    const route = input.routes[0]!;
    expect(() => defineReserbaseExtension({
      ...input,
      routes: [
        { ...route, path: "/vehicles/{vehicleId}/details" },
        { ...route, name: "vehicle.detail", path: "/vehicles/detail/{vehicleId}" },
      ],
    })).toThrow("collision");
    expect(() => defineReserbaseExtension({
      ...input,
      routes: [route, { ...route, name: "vehicle.current", path: "/vehicles/current" }],
    })).not.toThrow();
  });

  test("normalizes namespaces and freezes registration metadata", () => {
    const { entity, input, migration, validate } = extensionInput();
    const extension = defineReserbaseExtension(input);

    expect(extension.name).toBe("vehicle-service");
    expect(extension.permissions).toEqual([{
      name: "manage",
      description: "Manage vehicle facts",
      permissionId: "reserbase.extension.vehicle-service.manage",
    }]);
    expect(extension.routes).toEqual([expect.objectContaining({
      name: "vehicle.read",
      path: "/extensions/vehicle-service/vehicles/{vehicleId}",
      method: "GET",
      operationId: "extension.vehicle-service.vehicle.read",
      permissionId: "reserbase.extension.vehicle-service.manage",
    })]);
    expect(extension.administrationNavigation).toEqual([{
      name: "vehicles",
      label: "Vehicles",
      path: "/extensions/vehicle-service/vehicles",
      permissionId: "reserbase.extension.vehicle-service.manage",
    }]);
    expect(extension.entities[0]?.declaration).toBe(entity);
    expect(extension.migrations[0]?.declaration).toBe(migration);
    expect(extension.preCommitValidators[0]?.validate).toBe(validate);
    expect(extension.postCommitEffects[0]?.eventTypes).toEqual([
      "booking.created",
    ]);
    expect(extension.healthIndicators).toEqual([{
      name: "vehicle-store",
      critical: true,
    }]);
    expect(Object.isFrozen(extension)).toBe(true);
    expect(Object.isFrozen(extension.routes)).toBe(true);
    expect(Object.isFrozen(extension.routes[0])).toBe(true);
    expect(Object.isFrozen(extension.routes[0]?.openApi)).toBe(true);
    expect(Object.isFrozen(extension.schemas[0]?.schema)).toBe(true);
  });

  test("isolates accepted metadata from mutable source definitions", () => {
    const { input } = extensionInput();
    const extension = defineReserbaseExtension(input);

    input.permissions[0]!.name = "changed";
    input.routes[0]!.openApi.summary = "Changed";
    input.postCommitEffects[0]!.eventTypes.push("booking.cancelled");

    expect(extension.permissions[0]?.name).toBe("manage");
    expect(extension.routes[0]?.openApi).toMatchObject({
      summary: "Read one vehicle",
    });
    expect(extension.postCommitEffects[0]?.eventTypes).toEqual([
      "booking.created",
    ]);
  });

  test.each([
    "Vehicle-service",
    "vehicle--service",
    "vehicle_service",
    "core",
    "reserbase",
    `v${"e".repeat(64)}`,
  ])("rejects non-normalized or reserved extension name %s", (name) => {
    const { input } = extensionInput();
    expect(() => defineReserbaseExtension({ ...input, name }))
      .toThrowError(new TypeError("Extension definition is invalid"));
  });

  test("rejects duplicate local names and unregistered route permissions", () => {
    const { input } = extensionInput();
    expect(() => defineReserbaseExtension({
      ...input,
      permissions: [input.permissions[0]!, input.permissions[0]!],
    })).toThrowError(new TypeError("Extension definition is invalid"));
    expect(() => defineReserbaseExtension({
      ...input,
      routes: [input.routes[0]!, { ...input.routes[0]! }],
    })).toThrowError(new TypeError("Extension definition is invalid"));
    expect(() => defineReserbaseExtension({
      ...input,
      routes: [{ ...input.routes[0]!, permission: "read" }],
    })).toThrowError(new TypeError("Extension definition is invalid"));
  });

  test.each([0, 5_001, 1.5])(
    "rejects unbounded validator timeout %s",
    (timeoutMilliseconds) => {
      const { input } = extensionInput();
      expect(() => defineReserbaseExtension({
        ...input,
        preCommitValidators: [{
          ...input.preCommitValidators[0]!,
          timeoutMilliseconds,
        }],
      })).toThrowError(new TypeError("Extension definition is invalid"));
    },
  );

  test("rejects accessors and proxy registration containers", () => {
    const { input } = extensionInput();
    const accessor = { ...input };
    Object.defineProperty(accessor, "name", {
      enumerable: true,
      get() { return "vehicle-service"; },
    });

    expect(() => defineReserbaseExtension(accessor))
      .toThrowError(new TypeError("Extension definition is invalid"));
    expect(() => defineReserbaseExtension(new Proxy(input, {})))
      .toThrowError(new TypeError("Extension definition is invalid"));
    expect(() => defineReserbaseExtension({
      ...input,
      routes: [new Proxy(input.routes[0]!, {})],
    })).toThrowError(new TypeError("Extension definition is invalid"));
  });
});

describe("extension OpenAPI composition", () => {
  test("composes namespaced extension paths, schemas, and permissions without changing core", () => {
    const extension = defineReserbaseExtension(extensionInput().input);
    const coreBefore = JSON.stringify(CORE_OPENAPI_FRAGMENT);
    const composed = composeExtensionOpenApi(
      CORE_OPENAPI_FRAGMENT,
      [extension],
    );

    expect(JSON.stringify(CORE_OPENAPI_FRAGMENT)).toBe(coreBefore);
    expect(composed).not.toBe(CORE_OPENAPI_FRAGMENT);
    expect(composed.paths).toMatchObject({
      "/organizations": expect.any(Object),
      "/extensions/vehicle-service/vehicles/{vehicleId}": {
        get: expect.objectContaining({
          operationId: "extension.vehicle-service.vehicle.read",
          summary: "Read one vehicle",
        }),
      },
    });
    expect(composed.components.schemas).toHaveProperty(
      "extension.vehicle-service.Vehicle",
    );
    expect(composed["x-reserbase-permissions"]).toEqual([
      "reserbase.system-organization.read",
      "reserbase.extension.vehicle-service.manage",
    ]);
    expect(Object.isFrozen(composed)).toBe(true);
    expect(Object.isFrozen(composed.paths)).toBe(true);
  });

  test.each([
    ["route", {
      paths: {
        ...CORE_OPENAPI_FRAGMENT.paths,
        "/extensions/vehicle-service/vehicles/{vehicleId}": {},
      },
    }],
    ["operation", {
      paths: {
        "/organizations": {
          get: {
            operationId: "extension.vehicle-service.vehicle.read",
            responses: {},
          },
        },
      },
    }],
    ["schema", {
      components: {
        schemas: {
          Organization: { type: "object" },
          "extension.vehicle-service.Vehicle": { type: "object" },
        },
      },
    }],
    ["permission", {
      "x-reserbase-permissions": [
        "reserbase.system-organization.read",
        "reserbase.extension.vehicle-service.manage",
      ],
    }],
  ] as const)("rejects %s collisions", (_kind, override) => {
    const extension = defineReserbaseExtension(extensionInput().input);
    const core = {
      ...CORE_OPENAPI_FRAGMENT,
      ...override,
    };

    expect(() => composeExtensionOpenApi(core, [extension]))
      .toThrowError(new TypeError("Extension OpenAPI composition has a collision"));
  });

  test("rejects duplicate configured extension names", () => {
    const extension = defineReserbaseExtension(extensionInput().input);
    expect(() => composeExtensionOpenApi(
      CORE_OPENAPI_FRAGMENT,
      [extension, extension],
    )).toThrowError(new TypeError(
      "Extension OpenAPI composition has a collision",
    ));
  });
});
