import {
  createDefaultIdentityService,
  createExchangeCredentialService,
  createExternalIdentityService,
  createOAuthManagementStore,
} from "@reserbase/auth";
import {
  createApplicationResult,
  createPublicCursorQuery,
  createSystemOperationScope,
  requireOrganizationContext,
  type ReserbaseRequestContext,
} from "@reserbase/core";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmAuditRepository,
  createTypeOrmExchangeCredentialRepository,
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
  createCredentialOperationServices,
  createCurrentOrganizationService,
  createIdempotencyService,
  createIdentityOperationServices,
  createOAuthManagementOperationServices,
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
  test("replays terminal missing revocations after concurrent keyed attempts", async () => {
    const namespace = createDatabaseNamespace({
      dialect: "sqlite",
      tablePrefix: "revoke_failures_",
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
      const executor = createPublicMutationExecutor({
        idempotency: createIdempotencyService({
          store: createTypeOrmSystemIdempotencyRepository(dataSource),
        }),
      });
      const audit = { append: vi.fn(async () => ({ auditEntryId: "unexpected" })) };
      const revokeClient = vi.fn<() => Promise<boolean>>();
      const revokeSigningKey = vi.fn<() => Promise<boolean>>();
      const revokeExternalIdentity = vi.fn<() => Promise<boolean>>();
      const oauth = createOAuthManagementOperationServices({
        audit: audit as never,
        mutationExecutor: executor,
        oauthClients: {
          async list() { return { items: [], nextCursor: null }; },
          async register() { throw new Error("not used"); },
          revoke: revokeClient,
        },
        signingKeys: {
          async list() { return { items: [], nextCursor: null }; },
          async rotate() { throw new Error("not used"); },
          revoke: revokeSigningKey,
        },
        externalIdentities: {
          async list() { return { items: [], nextCursor: null }; },
          async link() { throw new Error("not used"); },
          revoke: revokeExternalIdentity,
        },
      });
      const operationScope = createSystemOperationScope({
        principal: { kind: "principal", principalId: "system-admin" },
        requestId: "revoke-failure-request",
      });
      const cases = [
        {
          invoke: () => oauth.oauthClient.revoke(operationScope, {
            clientId: "missing-client",
            idempotencyKey: "missing-client-key",
          }),
          revoke: revokeClient,
        },
        {
          invoke: () => oauth.signingKey.revoke(operationScope, {
            keyId: "missing-signing-key",
            idempotencyKey: "missing-signing-key-key",
          }),
          revoke: revokeSigningKey,
        },
        {
          invoke: () => oauth.externalIdentity.revoke(operationScope, {
            externalIdentityId: "missing-external-identity",
            idempotencyKey: "missing-external-identity-key",
          }),
          revoke: revokeExternalIdentity,
        },
      ] as const;

      for (const testCase of cases) {
        let signalStarted!: () => void;
        let release!: () => void;
        const started = new Promise<void>((resolve) => {
          signalStarted = resolve;
        });
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        testCase.revoke.mockImplementationOnce(async () => {
          signalStarted();
          await held;
          return false;
        });

        const first = testCase.invoke();
        await started;
        await expect(testCase.invoke()).rejects.toMatchObject({
          code: "IDEMPOTENCY_IN_PROGRESS",
        });
        release();
        await expect(first).rejects.toMatchObject({
          code: "SYSTEM_RECORD_NOT_FOUND",
        });
        await expect(testCase.invoke()).rejects.toMatchObject({
          code: "SYSTEM_RECORD_NOT_FOUND",
        });
        expect(testCase.revoke).toHaveBeenCalledTimes(1);
      }

      expect(audit.append).not.toHaveBeenCalled();
      const records = await dataSource.getRepository(
        "ReserbaseSystemIdempotencyRecord",
      ).find();
      expect(records).toHaveLength(3);
      expect(records).toEqual(expect.arrayContaining([
        expect.objectContaining({ status: "COMPLETED" }),
        expect.objectContaining({ status: "COMPLETED" }),
        expect.objectContaining({ status: "COMPLETED" }),
      ]));
      expect(records.map(({ outcome }) => JSON.parse(outcome as string)))
        .toEqual([
          expect.objectContaining({
            category: "STABLE_ERROR",
            code: "SYSTEM_RECORD_NOT_FOUND",
          }),
          expect.objectContaining({
            category: "STABLE_ERROR",
            code: "SYSTEM_RECORD_NOT_FOUND",
          }),
          expect.objectContaining({
            category: "STABLE_ERROR",
            code: "SYSTEM_RECORD_NOT_FOUND",
          }),
        ]);
    } finally {
      await dataSource.destroy();
    }
  });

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
      const systemAudit = createSystemAuditService({
        store: createTypeOrmSystemAuditRepository(dataSource),
      });
      const systemOrganizations = createSystemOrganizationService({
        queries: publicTenancy.systemOrganizations,
        mutations: tenancy.systemOrganizations,
        mutationExecutor: systemExecutor,
        audit: systemAudit,
      });
      const organizationExecutor = createPublicMutationExecutor({
        idempotency: createIdempotencyService({
          store: createTypeOrmIdempotencyRepository(dataSource),
        }),
      });
      const organizationMutations = createOrganizationMutationSupport({
        audit: createTypeOrmAuditRepository(dataSource),
        executor: organizationExecutor,
      });
      const currentOrganization = createCurrentOrganizationService({
        queries: publicTenancy.currentOrganization,
        mutations: tenancy.currentOrganization,
        mutationSupport: organizationMutations,
      });
      const audit = createAuditQueryService({
        repository: createTypeOrmPublicAuditQueryRepository(dataSource),
      });
      const credentialProtectionKey = Uint8Array.from(Buffer.alloc(32, 19));
      const defaultIdentity = createDefaultIdentityService({
        credentialProtectionKey,
        dataSource,
      });
      const identity = createIdentityOperationServices({
        audit: systemAudit,
        identity: defaultIdentity,
        mutationExecutor: systemExecutor,
      });
      const oauthManagement = createOAuthManagementStore({
        credentialProtectionKey,
        dataSource,
      });
      const externalIdentityService = createExternalIdentityService({
        credentialProtectionKey,
        dataSource,
      });
      const oauth = createOAuthManagementOperationServices({
        audit: systemAudit,
        mutationExecutor: systemExecutor,
        oauthClients: oauthManagement.oauthClients,
        signingKeys: oauthManagement.signingKeys,
        externalIdentities: externalIdentityService,
      });
      await oauthManagement.signingKeys.rotate({ overlapSeconds: 900 });
      const exchangeCredentials = createExchangeCredentialService({
        audience: "https://example.test/api/reserbase/v1",
        credentialProtectionKey,
        dataSource,
        issuer: "https://example.test/api/reserbase/auth",
        permissionVersion: async () => 0,
        repository: createTypeOrmExchangeCredentialRepository(dataSource),
      });
      const credentials = createCredentialOperationServices({
        audit: createTypeOrmAuditRepository(dataSource),
        credentials: exchangeCredentials,
        mutations: organizationMutations,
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
        "user.list": identity.user.list,
        "user.create": identity.user.create,
        "authSession.list": identity.authSession.list,
        "authSession.revoke": identity.authSession.revoke,
        "multiFactor.read": identity.multiFactor.read,
        "multiFactor.reset": identity.multiFactor.reset,
        "oauthClient.list": oauth.oauthClient.list,
        "oauthClient.create": oauth.oauthClient.create,
        "oauthClient.revoke": oauth.oauthClient.revoke,
        "signingKey.list": oauth.signingKey.list,
        "signingKey.rotate": oauth.signingKey.rotate,
        "signingKey.revoke": oauth.signingKey.revoke,
        "externalIdentity.list": oauth.externalIdentity.list,
        "externalIdentity.link": oauth.externalIdentity.link,
        "externalIdentity.revoke": oauth.externalIdentity.revoke,
        "apiCredential.list": credentials.apiCredential.list,
        "apiCredential.create": credentials.apiCredential.create,
        "apiCredential.revoke": credentials.apiCredential.revoke,
        "applicationPassword.list": credentials.applicationPassword.list,
        "applicationPassword.create": credentials.applicationPassword.create,
        "applicationPassword.revoke": credentials.applicationPassword.revoke,
      });
      const services = createAuthorizedCoreOperationServices({
        authorization: createPublicAuthorizationService({
          state: createTypeOrmPublicAuthorizationStateRepository(dataSource),
        }),
        services: Object.freeze(raw) as unknown as CoreOperationServices,
      });
      const systemContext = requestContext({
        permissionIds: [
          "reserbase.system-organization.manage",
          "reserbase.system-organization.read",
          "reserbase.audit.read",
          "reserbase.oauth-client.manage",
          "reserbase.signing-key.manage",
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
        permissionIds: [
          "reserbase.organization.read",
          "reserbase.api-credential.manage",
        ],
      });
      await tenancy.memberships.insert(
        requireOrganizationContext(organizationContext),
        {
          membershipId: "membership-system-admin",
          principalId: "system-admin",
          roles: ["ORG_ADMIN"],
          assignedScopeNodeIds: [],
          permissionIds: [
            "reserbase.organization.read",
            "reserbase.api-credential.manage",
          ],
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
      await expect(services["oauthClient.create"]({
        context: systemContext,
        target: {},
        arguments: [{
          clientId: "integration-client",
          clientType: "PUBLIC",
          redirectUris: ["https://client.example/callback"],
          grantTypes: ["authorization_code"],
          scopes: ["openid"],
        }],
      })).resolves.toMatchObject({
        resource: {
          clientId: "integration-client",
          clientType: "PUBLIC",
        },
        secret: null,
      });
      await expect(services["signingKey.rotate"]({
        context: systemContext,
        target: {},
        arguments: [{
          overlapSeconds: 900,
          idempotencyKey: "integration-signing-key-rotate",
        }],
      })).resolves.toMatchObject({
        category: "CREATED",
        payload: { keyId: expect.any(String) },
      });
      await expect(services["apiCredential.create"]({
        context: { ...organizationContext, authenticationMethod: "interactive" },
        target: {},
        arguments: [{
          label: "Integration automation",
          scopes: ["api:read"],
          subjectKind: "USER",
        }],
      })).resolves.toMatchObject({
        resource: { credentialId: expect.any(String) },
        secret: expect.any(String),
      });
      for (const operationId of ["apiCredential.create", "applicationPassword.create"] as const) {
        await expect(services[operationId]({
          context: { ...organizationContext, authenticationMethod: "delegated" },
          target: {},
          arguments: [{ label: "Delegated client" }],
        })).rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
      }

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
