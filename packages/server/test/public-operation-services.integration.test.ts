import {
  createApplicationResult,
  createPublicCursorQuery,
  requireOrganizationContext,
  type ReserbaseRequestContext,
} from "@reserbase/core";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmAuditRepository,
  createTypeOrmIdempotencyRepository,
  createTypeOrmPublicAuditQueryRepository,
  createTypeOrmPublicAuthorizationStateRepository,
  createTypeOrmPublicTenancyRepositories,
  createTypeOrmSystemAuditRepository,
  createTypeOrmSystemIdempotencyRepository,
  createTypeOrmTenancyRepositories,
} from "@reserbase/typeorm";
import { DataSource } from "typeorm";
import { describe, expect, test, vi } from "vitest";

import {
  CORE_OPERATION_IDS,
  createAuditQueryService,
  createAuthorizedCoreOperationServices,
  createCurrentOrganizationService,
  createIdempotencyService,
  createOrganizationMutationSupport,
  createPublicAuthorizationService,
  createPublicMutationExecutor,
  createSystemAuditService,
  createSystemOrganizationService,
  type CoreOperationServices,
  type PublicOperationHandler,
} from "../src/index.js";

function requestContext(input: Readonly<{
  organizationId?: string;
  permissionIds: readonly string[];
}>): ReserbaseRequestContext {
  return Object.freeze({
    principal: Object.freeze({
      kind: "principal" as const,
      principalId: "system-admin",
    }),
    ...(input.organizationId === undefined
      ? {}
      : { organizationId: input.organizationId }),
    locale: "en",
    timeZone: "UTC",
    permissions: Object.freeze(input.permissionIds.map((permissionId) => (
      Object.freeze({ permissionId })
    ))),
    requestId: `request-${input.organizationId ?? "system"}`,
  });
}

function noop(): PublicOperationHandler {
  return vi.fn(async () => createApplicationResult({
    category: "VALUE",
    payload: null,
  }));
}

describe("HTTP-neutral public operation services", () => {
  test("authorizes, mutates, replays, and queries audit through persisted state", async () => {
    const namespace = createDatabaseNamespace({
      dialect: "sqlite",
      tablePrefix: "public_services_",
    });
    const dataSource = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      ...createReserbaseDataSourceConfiguration(namespace),
    });
    await dataSource.initialize();
    try {
      await dataSource.runMigrations();
      await dataSource.getRepository("ReserbasePrincipal").insert({
        principalId: "system-admin",
        kind: "principal",
      });
      await dataSource.getRepository("ReserbasePrincipalSystemRole").insert({
        principalId: "system-admin",
        role: "SYSTEM_ADMIN",
      });

      const tenancy = createTypeOrmTenancyRepositories(dataSource);
      const publicTenancy = createTypeOrmPublicTenancyRepositories(dataSource);
      const systemExecutor = createPublicMutationExecutor({
        idempotency: createIdempotencyService({
          store: createTypeOrmSystemIdempotencyRepository(dataSource),
        }),
      });
      const systemOrganizations = createSystemOrganizationService({
        queries: publicTenancy.systemOrganizations,
        mutations: tenancy.systemOrganizations,
        mutationExecutor: systemExecutor,
        audit: createSystemAuditService({
          store: createTypeOrmSystemAuditRepository(dataSource),
        }),
      });
      const organizationExecutor = createPublicMutationExecutor({
        idempotency: createIdempotencyService({
          store: createTypeOrmIdempotencyRepository(dataSource),
        }),
      });
      const currentOrganization = createCurrentOrganizationService({
        queries: publicTenancy.currentOrganization,
        mutations: tenancy.currentOrganization,
        mutationSupport: createOrganizationMutationSupport({
          audit: createTypeOrmAuditRepository(dataSource),
          executor: organizationExecutor,
        }),
      });
      const audit = createAuditQueryService({
        repository: createTypeOrmPublicAuditQueryRepository(dataSource),
      });
      const raw = Object.fromEntries(CORE_OPERATION_IDS.map((operationId) => [
        operationId,
        noop(),
      ])) as Record<string, PublicOperationHandler>;
      Object.assign(raw, {
        "systemOrganization.list": systemOrganizations.list,
        "systemOrganization.read": systemOrganizations.read,
        "systemOrganization.create": systemOrganizations.create,
        "systemOrganization.update": systemOrganizations.update,
        "systemOrganization.deactivate": systemOrganizations.deactivate,
        "organization.read": currentOrganization.read,
        "organization.update": currentOrganization.update,
        "audit.list": audit.list,
        "audit.read": audit.read,
      });
      const services = createAuthorizedCoreOperationServices({
        authorization: createPublicAuthorizationService({
          state: createTypeOrmPublicAuthorizationStateRepository(dataSource),
        }),
        services: Object.freeze(raw) as CoreOperationServices,
      });
      const systemContext = requestContext({
        permissionIds: [
          "reserbase.system-organization.manage",
          "reserbase.system-organization.read",
          "reserbase.audit.read",
        ],
      });
      const createInvocation = {
        context: systemContext,
        target: {},
        arguments: [{
          organizationId: "organization-created",
          displayName: "Created organization",
          state: "ACTIVE",
          idempotencyKey: "create-organization-key",
        }],
      } as const;

      const first = await services["systemOrganization.create"](
        createInvocation,
      );
      const replay = await services["systemOrganization.create"](
        createInvocation,
      );
      expect(first).toEqual(replay);
      expect(first).toMatchObject({
        category: "CREATED",
        payload: { organizationId: "organization-created" },
      });
      expect(await dataSource.getRepository("ReserbaseOrganization").countBy({
        organizationId: "organization-created",
      })).toBe(1);
      expect(await dataSource.getRepository("ReserbaseSystemAuditEntry").count())
        .toBe(1);

      const auditResult = await services["audit.list"]({
        context: systemContext,
        target: {},
        arguments: [createPublicCursorQuery({})],
      });
      expect(auditResult).toMatchObject({
        category: "VALUE",
        payload: { items: [expect.objectContaining({
          action: "system_organization.created",
        })] },
      });

      const organizationContext = requestContext({
        organizationId: "organization-created",
        permissionIds: ["reserbase.organization.read"],
      });
      await tenancy.memberships.insert(
        requireOrganizationContext(organizationContext),
        {
          membershipId: "membership-system-admin",
          principalId: "system-admin",
          roles: ["ORG_ADMIN"],
          assignedScopeNodeIds: [],
          permissionIds: ["reserbase.organization.read"],
          state: "ACTIVE",
        },
      );
      await expect(services["organization.read"]({
        context: organizationContext,
        target: {},
      })).resolves.toMatchObject({
        category: "VALUE",
        payload: { organizationId: "organization-created" },
      });

      await dataSource.getRepository("ReserbasePrincipalSystemRole").delete({
        principalId: "system-admin",
        role: "SYSTEM_ADMIN",
      });
      await expect(services["systemOrganization.list"]({
        context: systemContext,
        target: {},
        arguments: [createPublicCursorQuery({})],
      })).rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
    } finally {
      await dataSource.destroy();
    }
  });
});
