import { createApplicationResult, StableError } from "@reserbase/core";
import { createExampleProductionHost } from "@reserbase/example-shared";
import {
  createExtensionRegistry,
  createIdempotencyService,
  createPublicAuthorizationService,
  createPublicMutationExecutor,
  type ExtensionRouteRuntime,
} from "@reserbase/server";
import {
  createDatabaseNamespace,
  createTypeOrmAuditRepository,
  createTypeOrmIdempotencyRepository,
  createTypeOrmPublicAuthorizationStateRepository,
  type DatabaseNamespace,
} from "@reserbase/typeorm";
import type { DataSource } from "typeorm";

import {
  autoServiceExtension,
  autoServiceVehicleEntityName,
  createAutoServiceVehicleEntity,
  createAutoServiceVehicleMigration,
  type AutoServiceHostVehicleRecord,
} from "./extension.js";
import { prepareVehicleBooking } from "./booking-extension.js";
import { VehiclePage } from "./vehicle-page.js";

type Registry = ReturnType<typeof createExtensionRegistry>;
const registries = new WeakMap<DataSource, Registry>();

export function autoServiceRegistry(dataSource: DataSource): Registry {
  const existing = registries.get(dataSource);
  if (existing !== undefined) return existing;
  const registry = createExtensionRegistry({
    registrations: [{
      extension: autoServiceExtension,
      routes: ["vehicle.read", "vehicle.summary"].map<ExtensionRouteRuntime>((name) => ({
        name,
        organizationContextRequired: true,
        authorities: [{ kind: "ORGANIZATION", roles: ["ORG_ADMIN"] }],
        idempotencyRequired: false,
        success: "VALUE",
        errorCodes: ["AUTHORIZATION_DENIED", "TENANT_RECORD_NOT_FOUND"],
        scenarioIds: ["VS-01", "VS-02", "CX-10"],
        async handle({ operationScope, parameters }) {
          const row = await dataSource.getRepository<AutoServiceHostVehicleRecord>(autoServiceVehicleEntityName)
            .findOneBy({ organizationId: operationScope.organizationId, vehicleId: parameters.vehicleId });
          if (row === null) throw new StableError("TENANT_RECORD_NOT_FOUND", "Vehicle unavailable.");
          return createApplicationResult({
            category: "VALUE",
            payload: {
              vehicleId: row.vehicleId,
              ...(name === "vehicle.read" ? { bookingId: row.bookingId } : {}),
              category: row.category,
              manufacturer: row.manufacturer,
              model: row.model,
            },
          });
        },
      })),
      administrationPages: [{ name: "vehicles", render: VehiclePage }],
      healthChecks: [{
        name: "vehicle-store",
        async check() {
          await dataSource.getRepository(autoServiceVehicleEntityName).count();
          return { status: "available" };
        },
      }],
    }],
    authorization: {
      authorize(...args) {
        return createPublicAuthorizationService({
          state: createTypeOrmPublicAuthorizationStateRepository(dataSource),
        }).authorize(...args);
      },
    },
    audit: {
      append(...args) {
        return createTypeOrmAuditRepository(dataSource).append(...args);
      },
      list(...args) {
        return createTypeOrmAuditRepository(dataSource).list(...args);
      },
    },
    mutationExecutor: {
      execute(...args) {
        return createPublicMutationExecutor({
          idempotency: createIdempotencyService({ store: createTypeOrmIdempotencyRepository(dataSource) }),
        }).execute(...args);
      },
    },
  });
  registries.set(dataSource, registry);
  return registry;
}

function vehicleNamespace(namespace: DatabaseNamespace, env: NodeJS.ProcessEnv): DatabaseNamespace {
  if (namespace.strategy === "schema") return createDatabaseNamespace({ dialect: "postgres", schema: "public" });
  if (namespace.strategy === "database") {
    const existingDatabase = URL.parse(env.RESERBASE_DATABASE_URL ?? "")?.pathname.slice(1);
    if (!existingDatabase || existingDatabase === namespace.database) {
      throw new TypeError("The vehicle host and core databases must be configured separately.");
    }
    return createDatabaseNamespace({ dialect: "mysql", database: existingDatabase });
  }
  return createDatabaseNamespace({ dialect: namespace.dialect, tablePrefix: `host_${namespace.tablePrefix}` });
}

export function createAutoServiceProductionHost(env = process.env) {
  return createExampleProductionHost({
    scenario: "auto-service",
    env,
    extensions: (namespace) => {
      const hostNamespace = vehicleNamespace(namespace, env);
      return {
        extensionEntities: [createAutoServiceVehicleEntity(hostNamespace)],
        extensionMigrations: [createAutoServiceVehicleMigration(hostNamespace)],
      };
    },
    extensionRegistry: autoServiceRegistry,
    preparePublicCreation: prepareVehicleBooking,
  });
}

export const autoServiceComposition = createAutoServiceProductionHost();
export const autoServiceReserbase = autoServiceComposition.next;
