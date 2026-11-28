const databaseDialect = { type: "string", enum: ["postgres", "mysql", "sqlite"] };
const warnings = {
  type: "array",
  items: { type: "string", enum: ["SQLITE_SINGLE_NODE_ONLY"] },
};
const count = { type: "integer", minimum: 0 };

export const operationalSchemas = {
  OperationalProbe: {
    type: "object",
    additionalProperties: false,
    required: ["components"],
    properties: {
      components: {
        type: "array",
        items: { $ref: "#/components/schemas/OperationalComponent" },
      },
    },
  },
  OperationalComponent: {
    type: "object",
    additionalProperties: false,
    required: ["name", "status"],
    properties: {
      name: { type: "string" },
      status: { type: "string", enum: ["available", "degraded", "unavailable"] },
      errorCode: { type: "string" },
    },
  },
  OperationalMigrationCurrent: {
    type: "object",
    additionalProperties: false,
    required: ["status", "dialect", "applied", "pending", "warnings"],
    properties: {
      status: { type: "string", enum: ["current"] },
      dialect: databaseDialect,
      applied: count,
      pending: { ...count, maximum: 0 },
      warnings,
    },
  },
  OperationalMigrationPending: {
    type: "object",
    additionalProperties: false,
    required: ["status", "dialect", "applied", "pending", "warnings"],
    properties: {
      status: { type: "string", enum: ["pending"] },
      dialect: databaseDialect,
      applied: count,
      pending: { ...count, minimum: 1 },
      warnings,
    },
  },
  OperationalMigrationUnavailable: {
    type: "object",
    additionalProperties: false,
    required: ["status", "errorCode", "warnings"],
    properties: {
      status: { type: "string", enum: ["unavailable"] },
      dialect: databaseDialect,
      errorCode: {
        type: "string",
        enum: [
          "MIGRATION_CHECK_FAILED",
          "MIGRATION_CHECK_TIMEOUT",
          "MIGRATION_CHECK_NOT_CONFIGURED",
        ],
      },
      warnings,
    },
  },
};

const probeHeaders = {
  "Cache-Control": { schema: { type: "string", enum: ["no-store"] } },
};

function operationalResponse(description: string, ...schemas: string[]) {
  const references = schemas.map((name) => ({
    $ref: `#/components/schemas/${name}`,
  }));
  return {
    description,
    headers: probeHeaders,
    content: {
      "application/json": {
        schema: references.length === 1 ? references[0] : { oneOf: references },
      },
    },
  };
}

function operationalPath(
  operationId: string,
  success: ReturnType<typeof operationalResponse>,
  unavailable?: ReturnType<typeof operationalResponse>,
) {
  return {
    get: {
      operationId,
      security: unavailable === undefined ? [] : [{}, { operationalProbeBearer: [] }],
      ...(unavailable === undefined ? {} : {
        description: "Requires the host's configured operational probe access. The generated host uses a dedicated bearer credential.",
      }),
      "x-reserbase-operational": true,
      responses: {
        200: success,
        ...(unavailable === undefined ? {} : {
          404: { description: "Probe access is unavailable or denied.", headers: probeHeaders },
          503: unavailable,
        }),
      },
    },
  };
}

export const operationalPaths = {
  "/liveness": operationalPath(
    "diagnostics.liveness",
    operationalResponse("Process is live", "OperationalProbe"),
  ),
  "/readiness": operationalPath(
    "diagnostics.readiness",
    operationalResponse("Required components are ready", "OperationalProbe"),
    operationalResponse("A required component is unavailable", "OperationalProbe"),
  ),
  "/migrations": operationalPath(
    "diagnostics.migrations",
    operationalResponse("Required migrations are applied", "OperationalMigrationCurrent"),
    operationalResponse(
      "Migrations are pending or could not be checked",
      "OperationalMigrationPending",
      "OperationalMigrationUnavailable",
    ),
  ),
};
