import { StableError } from "@reserbase/core";
import { defineReserbaseExtension } from "@reserbase/server";
import type { DatabaseNamespace } from "@reserbase/typeorm";
import {
  EntitySchema,
  type MigrationInterface,
  type QueryRunner,
} from "typeorm";

export type AutoServiceKind =
  | "GENERIC_INSPECTION"
  | "CATEGORY_SERVICE"
  | "MANUFACTURER_SERVICE";

export interface VehicleInput {
  readonly vehicleId: string;
  readonly category?: string;
  readonly manufacturer?: string;
  readonly model?: string;
}

export interface AutoServiceVehicleValidationInput {
  readonly serviceKind: AutoServiceKind;
  readonly vehicle: VehicleInput;
}

export interface AutoServiceHostVehicleRecord {
  readonly organizationId: string;
  readonly vehicleId: string;
  readonly bookingId: string;
  readonly category: string | null;
  readonly manufacturer: string | null;
  readonly model: string | null;
}

export const autoServiceVehicleEntityName = "AutoServiceHostVehicle";
export const autoServiceVehicleTableBaseName = "host_vehicle";
const autoServiceKinds = new Set<AutoServiceKind>([
  "GENERIC_INSPECTION",
  "CATEGORY_SERVICE",
  "MANUFACTURER_SERVICE",
]);
const vehicleReadSecurity = [{ bearerAuth: [] }];

function tableName(namespace: DatabaseNamespace) {
  return namespace.strategy === "prefix"
    ? `${namespace.tablePrefix}${autoServiceVehicleTableBaseName}`
    : autoServiceVehicleTableBaseName;
}

function qualifiedTableName(namespace: DatabaseNamespace) {
  const name = tableName(namespace);
  if (namespace.strategy === "schema") {
    return `"${namespace.schema}"."${name}"`;
  }
  if (namespace.strategy === "database") {
    return `\`${namespace.database}\`.\`${name}\``;
  }
  return namespace.dialect === "mysql" ? `\`${name}\`` : `"${name}"`;
}

export function createAutoServiceVehicleEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<AutoServiceHostVehicleRecord>({
    name: autoServiceVehicleEntityName,
    tableName: tableName(namespace),
    ...(namespace.strategy === "schema" ? { schema: namespace.schema } : {}),
    ...(namespace.strategy === "database" ? { database: namespace.database } : {}),
    columns: {
      organizationId: {
        name: "organization_id",
        type: String,
        length: 64,
        primary: true,
      },
      vehicleId: {
        name: "vehicle_id",
        type: String,
        length: 64,
        primary: true,
      },
      bookingId: { name: "booking_id", type: String, length: 64 },
      category: { type: String, length: 64, nullable: true },
      manufacturer: { type: String, length: 64, nullable: true },
      model: { type: String, length: 128, nullable: true },
    },
  });
}

type MigrationConstructor = new () => MigrationInterface;

export function createAutoServiceVehicleMigration(
  namespace: DatabaseNamespace,
): MigrationConstructor {
  const physicalTableName = qualifiedTableName(namespace);
  return class AutoServiceVehicle1000000000001 implements MigrationInterface {
    readonly name = "AutoServiceVehicle1000000000001";

    async up(queryRunner: QueryRunner): Promise<void> {
      const identifier = namespace.dialect === "mysql" ? "`" : '"';
      const engine = namespace.dialect === "mysql" ? " ENGINE=InnoDB" : "";
      await queryRunner.query(
        `CREATE TABLE ${physicalTableName} (`
          + `${identifier}organization_id${identifier} varchar(64) NOT NULL, `
          + `${identifier}vehicle_id${identifier} varchar(64) NOT NULL, `
          + `${identifier}booking_id${identifier} varchar(64) NOT NULL, `
          + `${identifier}category${identifier} varchar(64), `
          + `${identifier}manufacturer${identifier} varchar(64), `
          + `${identifier}model${identifier} varchar(128), `
          + `PRIMARY KEY (`
          + `${identifier}organization_id${identifier}, `
          + `${identifier}vehicle_id${identifier}`
          + `))${engine}`,
      );
    }

    async down(queryRunner: QueryRunner): Promise<void> {
      await queryRunner.query(`DROP TABLE ${physicalTableName}`);
    }
  };
}

function compatibilityFailure() {
  return new StableError(
    "VEHICLE_COMPATIBILITY_REJECTED",
    "Vehicle facts are not compatible with the selected service.",
  );
}

export function validateAutoServiceVehicleCompatibility(
  value: AutoServiceVehicleValidationInput,
) {
  if (
    typeof value !== "object"
    || value === null
    || typeof value.vehicle !== "object"
    || value.vehicle === null
    || !autoServiceKinds.has(value.serviceKind)
    || typeof value.vehicle.vehicleId !== "string"
    || value.vehicle.vehicleId.trim().length < 1
    || value.vehicle.vehicleId.length > 64
    || Object.keys(value.vehicle).some((key) => !["vehicleId", "category", "manufacturer", "model"].includes(key))
    || (
      value.vehicle.category !== undefined
      && (typeof value.vehicle.category !== "string" || value.vehicle.category.length > 64)
    )
    || (
      value.vehicle.manufacturer !== undefined
      && (typeof value.vehicle.manufacturer !== "string" || value.vehicle.manufacturer.length > 64)
    )
    || (
      value.vehicle.model !== undefined
      && (typeof value.vehicle.model !== "string" || value.vehicle.model.length > 128)
    )
  ) {
    throw new TypeError("Auto-service vehicle validation input is invalid.");
  }
  if (
    (value.serviceKind === "CATEGORY_SERVICE" && value.vehicle.category !== "CAR")
    || (
      value.serviceKind === "MANUFACTURER_SERVICE"
      && (
        value.vehicle.category !== "CAR"
        || value.vehicle.manufacturer !== "ACME"
      )
    )
  ) {
    throw compatibilityFailure();
  }
}

export const autoServiceExtension = defineReserbaseExtension({
  name: "auto-service",
  permissions: [{
    name: "manage",
    description: "Manage auto-service vehicle facts",
  }],
  routes: [{
    name: "vehicle.read",
    path: "/vehicles/{vehicleId}",
    method: "GET",
    permission: "manage",
    openApi: {
      summary: "Read one auto-service vehicle",
      security: vehicleReadSecurity,
      parameters: [{
        name: "vehicleId", in: "path", required: true,
        schema: { type: "string", minLength: 1, maxLength: 64 },
      }],
      responses: { "200": {
        description: "Vehicle",
        content: { "application/json": {
          schema: { $ref: "#/components/schemas/extension.auto-service.Vehicle" },
        } },
      } },
      "x-reserbase-errors": ["AUTHORIZATION_DENIED", "TENANT_RECORD_NOT_FOUND"],
    },
  }, {
    name: "vehicle.summary",
    path: "/vehicle-summaries/{vehicleId}",
    method: "GET",
    permission: "manage",
    openApi: {
      summary: "Read vehicle facts for administration",
      security: vehicleReadSecurity,
      parameters: [{
        name: "vehicleId", in: "path", required: true,
        schema: { type: "string", minLength: 1, maxLength: 64 },
      }],
      responses: { "200": {
        description: "Vehicle facts",
        content: { "application/json": {
          schema: { $ref: "#/components/schemas/extension.auto-service.VehicleSummary" },
        } },
      } },
      "x-reserbase-errors": ["AUTHORIZATION_DENIED", "TENANT_RECORD_NOT_FOUND"],
    },
  }],
  schemas: [{
    name: "Vehicle",
    schema: {
      type: "object",
      properties: {
        vehicleId: { type: "string" },
        bookingId: { type: "string" },
        category: { type: ["string", "null"] },
        manufacturer: { type: ["string", "null"] },
        model: { type: ["string", "null"] },
      },
      required: ["vehicleId", "bookingId", "category", "manufacturer", "model"],
    },
  }, {
    name: "VehicleSummary",
    schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        vehicleId: { type: "string" },
        category: { type: ["string", "null"] },
        manufacturer: { type: ["string", "null"] },
        model: { type: ["string", "null"] },
      },
      required: ["vehicleId", "category", "manufacturer", "model"],
    },
  }],
  entities: [{
    name: "vehicle",
    declaration: createAutoServiceVehicleEntity,
  }],
  migrations: [{
    name: "vehicle-table",
    declaration: createAutoServiceVehicleMigration,
  }],
  preCommitValidators: [{
    name: "vehicle-compatibility",
    timeoutMilliseconds: 250,
    validate: validateAutoServiceVehicleCompatibility as (value: unknown) => void,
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
});
