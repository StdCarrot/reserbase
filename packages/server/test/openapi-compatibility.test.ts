import { readFileSync } from "node:fs";

import { CORE_PUBLIC_PERMISSION_IDS } from "@reserbase/core";
import { describe, expect, test } from "vitest";

import {
  CORE_OPENAPI_DOCUMENT,
  CORE_OPERATION_IDS,
  CORE_ROUTES,
  createConfiguredOpenApiDocument,
  defineReserbaseExtension,
  findOpenApiBreakingChanges,
  findRetainedOpenApiBreakingChanges,
} from "../src/index.js";

function snapshot() {
  return JSON.parse(readFileSync(
    new URL("./fixtures/openapi-v1.json", import.meta.url),
    "utf8",
  )) as Record<string, unknown>;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function operation(document: Record<string, any>, operationId: string) {
  for (const path of Object.values(document.paths) as Record<string, any>[]) {
    for (const candidate of Object.values(path)) {
      if (candidate?.operationId === operationId) return candidate;
    }
  }
  throw new TypeError(`Missing operation ${operationId}`);
}

const ONE_TIME_SECRET_OPERATION_IDS = [
  "oauthClient.create",
  "apiCredential.create",
  "applicationPassword.create",
  "webhookSubscription.create",
  "webhookSubscription.rotate",
] as const;

describe("core OpenAPI 3.1 contract", () => {
  test("publishes the runtime limits and permits partial scope and credential bodies", () => {
    const document = CORE_OPENAPI_DOCUMENT as Record<string, any>;
    const requiredFor = (id: string) => (
      operation(document, id).requestBody.content["application/json"].schema.required
    );
    expect(requiredFor("scope.update")).toEqual([]);
    expect(requiredFor("apiCredential.create")).toEqual(["label", "scopes", "subjectKind"]);
    expect(requiredFor("applicationPassword.create")).toEqual(["label"]);
    expect(operation(document, "user.list").parameters.find(({ name }: { name: string }) => (
      name === "limit"
    )).schema.maximum).toBe(100);
  });

  test("publishes the four required availability inputs and the optional display zone", () => {
    const availability = operation(CORE_OPENAPI_DOCUMENT, "availability.read");
    expect(availability.parameters.filter(({ in: location }: { in: string }) => location === "query"))
      .toMatchObject([
        { name: "serviceOfferingId", required: true },
        { name: "startLocalDate", required: true },
        { name: "endLocalDate", required: true },
        { name: "durationMinutes", required: true },
        { name: "displayTimeZone", required: false },
      ]);
  });

  test("describes organization selection for the configured host", () => {
    const configured = (organizationContext: "CREDENTIAL_BOUND" | "HOST_RESOLVED") => (
      operation(createConfiguredOpenApiDocument([], {
        organizationContext, apiPath: "/reservations", operations: ["availability.read"],
      }), "availability.read")
    );
    const credentialBound = configured("CREDENTIAL_BOUND");
    const hostResolved = configured("HOST_RESOLVED");
    expect(credentialBound.security).toEqual([{ bearerAuth: [] }]);
    expect(credentialBound.parameters).not.toContainEqual(
      expect.objectContaining({ name: "X-Organization-Id" }),
    );
    expect(hostResolved.security).toEqual([{}, { bearerAuth: [] }]);
    expect(hostResolved.parameters).toContainEqual(
      expect.objectContaining({ name: "X-Organization-Id", required: false }),
    );
  });

  test("derives every stable operation from the route and operation catalogs", () => {
    const document = CORE_OPENAPI_DOCUMENT as unknown as Record<string, any>;
    const productPaths = Object.entries(document.paths).filter(([, path]: [string, any]) => (
      !path.get?.["x-reserbase-operational"]
    ));
    const operations = productPaths.map(([, path]) => path)
      .flatMap((path: any) => Object.values(path))
      .map((value: any) => value.operationId);

    expect(document.openapi).toBe("3.1.0");
    expect(new Set(operations)).toEqual(new Set(CORE_OPERATION_IDS));
    expect(operations).toHaveLength(117);
    expect(productPaths).toHaveLength(new Set(
      CORE_ROUTES.map(({ path }) => path),
    ).size);
    expect(document["x-reserbase-permissions"])
      .toEqual([...CORE_PUBLIC_PERMISSION_IDS].sort());
    expect(JSON.stringify(document)).not.toContain(process.cwd());
    expect(JSON.stringify(document)).not.toMatch(
      /(?:generatedAt|timestamp)\s*"?:/i,
    );
  });

  test("documents full server operational access and response schemas", () => {
    const document = CORE_OPENAPI_DOCUMENT as Record<string, any>;
    const liveness = document.paths["/liveness"].get;
    const readiness = document.paths["/readiness"].get;
    const migrations = document.paths["/migrations"].get;
    expect(liveness.operationId).toBe("diagnostics.liveness");
    expect(readiness.operationId).toBe("diagnostics.readiness");
    expect(migrations.operationId).toBe("diagnostics.migrations");
    expect(liveness.responses).not.toHaveProperty("503");
    for (const endpoint of [liveness, readiness, migrations]) {
      expect(endpoint.responses[200].headers["Cache-Control"].schema.enum).toEqual(["no-store"]);
    }
    expect(liveness.security).toEqual([]);
    for (const endpoint of [readiness, migrations]) {
      expect(endpoint.security).toEqual([{}, { operationalProbeBearer: [] }]);
      expect(endpoint.responses[404]).not.toHaveProperty("content");
      expect(endpoint.responses[404].headers["Cache-Control"].schema.enum).toEqual(["no-store"]);
    }
    expect(readiness.responses[503].content["application/json"].schema).toEqual({
      $ref: "#/components/schemas/OperationalProbe",
    });
    expect(migrations.responses[503].content["application/json"].schema.oneOf).toEqual([
      { $ref: "#/components/schemas/OperationalMigrationPending" },
      { $ref: "#/components/schemas/OperationalMigrationUnavailable" },
    ]);
  });

  test("keeps organization, idempotency, nullable, success, and error metadata", () => {
    const document = CORE_OPENAPI_DOCUMENT as unknown as Record<string, any>;
    const create = operation(document, "booking.create");
    expect(create.parameters).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "X-Organization-Id", required: false }),
      expect.objectContaining({ name: "Idempotency-Key", required: true }),
    ]));
    expect(create.responses).toHaveProperty("201");
    expect(create["x-reserbase-errors"]).toEqual(expect.arrayContaining([
      "AUTHORIZATION_DENIED",
      "IDEMPOTENCY_CONFLICT",
    ]));

    const cancel = operation(document, "booking.cancel");
    expect(cancel.requestBody.content["application/json"].schema.properties.reason)
      .toEqual({ type: ["string", "null"] });
    expect(Object.isFrozen(
      cancel.requestBody.content["application/json"].schema.properties.reason.type,
    )).toBe(true);
    expect(operation(document, "occurrence.deactivate").responses)
      .toHaveProperty("204");
  });

  test("publishes exact typed one-time issuance response contracts", () => {
    const document = CORE_OPENAPI_DOCUMENT as unknown as Record<string, any>;

    for (const operationId of CORE_OPERATION_IDS) {
      expect(operation(document, operationId)["x-reserbase-result-policy"])
        .toBe(
          ONE_TIME_SECRET_OPERATION_IDS.includes(operationId as never)
            ? "ONE_TIME_SECRET"
            : "APPLICATION",
        );
    }

    for (const operationId of ONE_TIME_SECRET_OPERATION_IDS) {
      const issuance = operation(document, operationId);
      expect(issuance.parameters).not.toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "Idempotency-Key" }),
      ]));
      expect(issuance["x-reserbase-errors"])
        .toContain("IDEMPOTENCY_NOT_SUPPORTED");
      const successStatus = operationId === "webhookSubscription.rotate"
        ? "200"
        : "201";
      const schema = issuance.responses[successStatus].content[
        "application/json"
      ].schema;
      expect(schema).toMatchObject({
        type: "object",
        additionalProperties: false,
        required: ["resource", "secret"],
        properties: {
          resource: {
            type: "object",
            additionalProperties: false,
          },
        },
      });
      expect(schema.properties.resource.required.length).toBeGreaterThan(0);
    }

    expect(operation(document, "apiCredential.create").responses[
      "201"
    ].content["application/json"].schema.properties).toMatchObject({
      resource: {
        required: [
          "credentialId",
          "organizationId",
          "principalId",
          "subjectKind",
          "label",
          "scopes",
          "createdAt",
          "expiresAt",
          "lastUsedAt",
          "revokedAt",
        ],
      },
      secret: { type: "string", minLength: 1, maxLength: 4096 },
    });
    expect(operation(document, "applicationPassword.create").responses[
      "201"
    ].content["application/json"].schema.properties).toMatchObject({
      resource: {
        required: [
          "applicationPasswordId",
          "organizationId",
          "principalId",
          "label",
          "scopes",
          "createdAt",
          "expiresAt",
          "lastUsedAt",
          "revokedAt",
        ],
      },
      secret: { type: "string", minLength: 1, maxLength: 4096 },
    });
    expect(operation(document, "oauthClient.create").responses[
      "201"
    ].content["application/json"].schema.properties).toMatchObject({
      resource: {
        required: [
          "clientId",
          "clientType",
          "redirectUris",
          "grantTypes",
          "scopes",
        ],
      },
      secret: { type: ["string", "null"], minLength: 1, maxLength: 4096 },
    });
    for (const operationId of [
      "webhookSubscription.create",
      "webhookSubscription.rotate",
    ]) {
      const status = operationId.endsWith(".rotate") ? "200" : "201";
      expect(operation(document, operationId).responses[status].content[
        "application/json"
      ].schema.properties).toMatchObject({
        resource: {
          required: [
            "organizationId",
            "subscriptionId",
            "endpointUrl",
            "eventTypes",
            "state",
            "signingVersion",
            "previousSigningValidUntil",
            "createdAt",
            "updatedAt",
            "disabledAt",
          ],
        },
        secret: { type: "string", minLength: 1, maxLength: 4096 },
      });
    }
  });

  test("matches the checked deterministic v1 snapshot", () => {
    expect(CORE_OPENAPI_DOCUMENT).toEqual(snapshot());
    expect(Object.isFrozen(CORE_OPENAPI_DOCUMENT)).toBe(true);
  });

  test("keeps namespaced booking extension data optional and bounded", () => {
    const document = CORE_OPENAPI_DOCUMENT as Record<string, any>;
    const booking = document.paths["/bookings"].post.requestBody.content["application/json"].schema;
    expect(booking.required).not.toContain("extensionData");
    expect(booking.properties.extensionData).toMatchObject({
      type: "object",
      maxProperties: 64,
      propertyNames: { pattern: "^[a-z](?:[a-z0-9]|-(?=[a-z0-9])){0,63}$" },
    });
  });

  test("composes configured extensions without changing the core document", () => {
    const before = JSON.stringify(CORE_OPENAPI_DOCUMENT);
    const extension = defineReserbaseExtension({
      name: "vehicle-service",
      permissions: [{ name: "read", description: "Read vehicles" }],
      routes: [{
        name: "vehicle.read",
        path: "/vehicles/{vehicleId}",
        method: "GET",
        permission: "read",
        openApi: { responses: { "200": { description: "Vehicle" } } },
      }],
      schemas: [{
        name: "Vehicle",
        schema: { type: "object", properties: { vehicleId: { type: "string" } } },
      }],
    });

    const configured = createConfiguredOpenApiDocument([extension]);

    expect(JSON.stringify(CORE_OPENAPI_DOCUMENT)).toBe(before);
    expect(configured.paths).toHaveProperty(
      "/extensions/vehicle-service/vehicles/{vehicleId}",
    );
    expect(configured.components.schemas)
      .toHaveProperty("extension.vehicle-service.Vehicle");
  });
});

describe("OpenAPI compatibility classification", () => {
  test("preserves the retained public contract independently of the generated snapshot", () => {
    const baseline = JSON.parse(readFileSync(
      new URL("./fixtures/openapi-v1-baseline.json", import.meta.url),
      "utf8",
    ));
    expect(findRetainedOpenApiBreakingChanges(baseline, CORE_OPENAPI_DOCUMENT)).toEqual([]);
    expect(findOpenApiBreakingChanges(baseline, CORE_OPENAPI_DOCUMENT))
      .toEqual(expect.arrayContaining([
        "parameter narrowed: user.list query limit",
        ...["serviceOfferingId", "startLocalDate", "endLocalDate", "durationMinutes"].map((name) => (
          `parameter narrowed: availability.read query ${name}`
        )),
      ]));

    const narrowed = clone(CORE_OPENAPI_DOCUMENT);
    operation(narrowed, "availability.read").parameters.find(({ name }: { name: string }) => (
      name === "displayTimeZone"
    )).required = true;
    expect(findRetainedOpenApiBreakingChanges(baseline, narrowed))
      .toEqual(["parameter narrowed: availability.read query displayTimeZone"]);
  });

  test("rejects removed operations, narrowed inputs, error changes, and responses", () => {
    const baseline = snapshot();

    const removed = clone(baseline) as any;
    delete removed.paths["/bookings"].post;
    expect(findOpenApiBreakingChanges(baseline, removed))
      .toContain("operation removed: booking.create");

    const narrowed = clone(baseline) as any;
    delete operation(narrowed, "booking.create").requestBody.content[
      "application/json"
    ].schema.properties.participantIds;
    expect(findOpenApiBreakingChanges(baseline, narrowed))
      .toContain("request narrowed: booking.create");

    const errorChanged = clone(baseline) as any;
    operation(errorChanged, "booking.create")["x-reserbase-errors"].pop();
    expect(findOpenApiBreakingChanges(baseline, errorChanged))
      .toContain("stable error removed: booking.create");

    const responseChanged = clone(baseline) as any;
    delete operation(responseChanged, "booking.create").responses["201"];
    expect(findOpenApiBreakingChanges(baseline, responseChanged))
      .toContain("response removed: booking.create 201");
  });

  test("identifies nested request, parameter, access, and referenced response changes", () => {
    const baseline = snapshot();
    const candidate = clone(baseline) as any;
    const create = operation(candidate, "booking.create");
    create.requestBody.content["application/json"].schema.properties.partySize.minimum = 50;
    create.parameters.find(({ name }: { name: string }) => name === "Idempotency-Key").schema.maxLength = 1;
    operation(candidate, "availability.read").security = [{ bearerAuth: [] }];
    candidate.components.schemas.OperationalComponent.properties.status.enum = ["available"];
    expect(findOpenApiBreakingChanges(baseline, candidate)).toEqual(expect.arrayContaining([
      "request narrowed: booking.create",
      "parameter narrowed: booking.create header Idempotency-Key",
      "access narrowed: availability.read",
      "response schema changed: diagnostics.liveness 200",
    ]));
  });

  test("permits documented additive paths, fields, errors, and responses", () => {
    const baseline = snapshot();
    const additive = clone(baseline) as any;
    const create = operation(additive, "booking.create");
    create.requestBody.content["application/json"].schema.properties.note = {
      type: "string",
    };
    create["x-reserbase-errors"].push("BOOKING_NOTE_INVALID");
    create.responses["202"] = { description: "Accepted" };
    additive.paths["/future"] = {
      get: { operationId: "future.read", responses: { "200": {} } },
    };

    expect(findOpenApiBreakingChanges(baseline, additive)).toEqual([]);
  });
});
