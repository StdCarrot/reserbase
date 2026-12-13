import {
  createPublicKey,
  randomBytes,
  verify,
} from "node:crypto";

import { DataSource } from "typeorm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmExchangeCredentialRepository,
} from "../../typeorm/src/index.js";
import {
  createAuthAdapter,
  createExchangeCredentialService,
  verifyBearerAccessToken,
  type ExchangeCredentialAuditEvent,
} from "../src/index.js";
import { createOAuthSigningKeyService } from "../src/oauth/signing-keys.js";

function decodeJwt(value: string) {
  const [header, payload, signature, extra] = value.split(".");
  if (
    header === undefined
    || payload === undefined
    || signature === undefined
    || extra !== undefined
  ) {
    throw new TypeError("Expected a compact JWT.");
  }
  return {
    header: JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as
      Record<string, unknown>,
    payload: JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as
      Record<string, unknown>,
    signingInput: `${header}.${payload}`,
    signature,
  };
}

function serializedError(error: unknown) {
  if (!(error instanceof Error)) {
    return error;
  }
  return {
    ...Object.fromEntries(Object.entries(error)),
    message: error.message,
    name: error.name,
    stack: error.stack,
  };
}

async function captureRejectedOperation(operation: () => Promise<unknown>) {
  try {
    await operation();
  } catch (error) {
    return serializedError(error);
  }
  throw new TypeError("Expected the credential operation to reject.");
}

function expectRawCredentialsAbsent(
  rawCredentials: readonly string[],
  ...surfaces: readonly unknown[]
) {
  const serialized = JSON.stringify(surfaces);
  for (const rawCredential of rawCredentials) {
    expect(serialized).not.toContain(rawCredential);
  }
}

describe("exchange and CalDAV credentials", () => {
  let dataSource: DataSource;
  let audits: ExchangeCredentialAuditEvent[];
  const credentialProtectionKey = randomBytes(32);

  beforeEach(async () => {
    audits = [];
    const configuration = createReserbaseDataSourceConfiguration(
      createDatabaseNamespace({
        dialect: "sqlite",
        tablePrefix: "exchange_",
      }),
    );
    dataSource = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      entities: [...configuration.entities],
      migrations: [...configuration.migrations],
      synchronize: configuration.synchronize,
    });
    await dataSource.initialize();
    await dataSource.runMigrations();
    for (const organizationId of ["organization-1", "organization-2"]) {
      await dataSource.getRepository("ReserbaseOrganization").insert({
        organizationId,
        displayName: organizationId,
        state: "ACTIVE",
      });
    }
    for (const principalId of ["user-1", "service-1"]) {
      await dataSource.getRepository("ReserbasePrincipal").insert({
        principalId,
        kind: "principal",
      });
      await dataSource.getRepository("ReserbaseMembership").insert({
        membershipId: `membership-${principalId}`,
        organizationId: "organization-1",
        permissionIds: ["reserbase.booking.read"],
        principalId,
        roles: principalId === "user-1" ? ["CUSTOMER"] : ["EMPLOYEE"],
        state: "ACTIVE",
      });
    }
  });

  afterEach(async () => {
    if (dataSource.isInitialized) {
      await dataSource.destroy();
    }
  });

  async function createService(permissionVersion = async () => 7) {
    const signingKeys = createOAuthSigningKeyService({
      credentialProtectionKey,
      dataSource,
    });
    await signingKeys.rotate({ overlapSeconds: 900 });
    return {
      service: createExchangeCredentialService({
        audience: "https://api.reserbase.test",
        audit: {
          async append(event) {
            audits.push(event);
          },
        },
        credentialProtectionKey,
        dataSource,
        issuer: "https://auth.reserbase.test",
        permissionVersion,
        repository: createTypeOrmExchangeCredentialRepository(dataSource),
      }),
      signingKeys,
    };
  }

  test("stores only hashes, displays secrets once, and exchanges user and service credentials for short JWTs", async () => {
    const { service, signingKeys } = await createService();
    const rawCredentialMarkers = new Set<string>();
    const issuedApiCredentials: Array<Readonly<{
      principalId: string;
      secret: string;
    }>> = [];
    for (
      const [principalId, subjectKind] of [
        ["user-1", "USER"],
        ["service-1", "SERVICE_PRINCIPAL"],
      ] as const
    ) {
      const issued = await service.createApiCredential({
        label: `${subjectKind} integration`,
        organizationId: "organization-1",
        principalId,
        scopes: ["booking:read", "booking:write"],
        subjectKind,
      });
      expect(issued.secret).toMatch(/^rb_api_[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/u);
      expect(rawCredentialMarkers.has(issued.secret)).toBe(false);
      rawCredentialMarkers.add(issued.secret);
      issuedApiCredentials.push({ principalId, secret: issued.secret });
      expect(issued.credential).not.toHaveProperty("secret");
      await expect(service.listApiCredentials({
        organizationId: "organization-1",
        principalId,
      })).resolves.toEqual([
        expect.objectContaining({
          credentialId: issued.credential.credentialId,
          scopes: ["booking:read", "booking:write"],
          subjectKind,
        }),
      ]);

      const exchanged = await service.exchangeApiCredential({
        apiCredential: issued.secret,
        organizationId: "organization-1",
      });
      expect(exchanged).toMatchObject({
        expiresIn: 900,
        scope: "booking:read booking:write",
        tokenType: "Bearer",
      });
      const jwt = decodeJwt(exchanged.accessToken);
      expect(jwt.header).toMatchObject({ alg: "ES256", typ: "at+jwt" });
      expect(jwt.payload).toMatchObject({
        active_organization: "organization-1",
        aud: "https://api.reserbase.test",
        credential_id: issued.credential.credentialId,
        credential_type: "api_credential",
        iss: "https://auth.reserbase.test",
        permission_version: 7,
        scope: "booking:read booking:write",
        sub: principalId,
      });
      expect(Number(jwt.payload.exp) - Number(jwt.payload.iat)).toBe(900);
      const publicJwks = await signingKeys.loadPublicJwks();
      const jwk = publicJwks.keys.find((candidate) => (
        candidate.kid === jwt.header.kid
      ));
      expect(jwk).toBeDefined();
      expect(verify(
        "sha256",
        Buffer.from(jwt.signingInput, "ascii"),
        {
          key: createPublicKey({
            format: "jwk",
            key: jwk as JsonWebKey,
          }),
          dsaEncoding: "ieee-p1363",
        },
        Buffer.from(jwt.signature, "base64url"),
      )).toBe(true);

      const adapter = createAuthAdapter({
        credentialProtectionKey,
        dataSource,
        issuer: "https://auth.reserbase.test",
        permissionVersion: async () => 7,
        publicClients: [],
        resourceAudience: "https://api.reserbase.test",
      });
      await expect(adapter.resolve(new Request(
        "https://api.reserbase.test/bookings",
        { headers: { authorization: `Bearer ${exchanged.accessToken}` } },
      ))).resolves.toMatchObject({
        organizationId: "organization-1",
        permissions: [{ permissionId: "reserbase.booking.read" }],
        principal: { kind: "principal", principalId },
        sessionId: issued.credential.credentialId,
      });
      const staleAdapter = createAuthAdapter({
        credentialProtectionKey,
        dataSource,
        issuer: "https://auth.reserbase.test",
        permissionVersion: async () => 8,
        publicClients: [],
        resourceAudience: "https://api.reserbase.test",
      });
      await expect(staleAdapter.resolve(new Request(
        "https://api.reserbase.test/bookings",
        { headers: { authorization: `Bearer ${exchanged.accessToken}` } },
      ))).resolves.toMatchObject({
        permissions: [],
        principal: { kind: "anonymous" },
      });
      await expect(adapter.resolve(new Request(
        "https://api.reserbase.test/bookings",
        { headers: { authorization: `Bearer ${issued.secret}` } },
      ))).resolves.toMatchObject({
        permissions: [],
        principal: { kind: "anonymous" },
      });

    }

    const rows = await dataSource.query(
      'SELECT * FROM "exchange_api_credential"',
    ) as unknown[];
    const managementReads: unknown[] = [];
    const rejectedErrors: unknown[] = [];
    for (const issued of issuedApiCredentials) {
      managementReads.push(await service.listApiCredentials({
        organizationId: "organization-1",
        principalId: issued.principalId,
      }));
      rejectedErrors.push(await captureRejectedOperation(async () => {
        await service.exchangeApiCredential({
          apiCredential: issued.secret,
          organizationId: "organization-2",
        });
      }));
    }
    expectRawCredentialsAbsent(
      [...rawCredentialMarkers],
      rows,
      audits,
      managementReads,
      rejectedErrors,
    );
  });

  test("enforces organization, expiry, and individual API credential revocation", async () => {
    const { service } = await createService();
    const active = await service.createApiCredential({
      label: "active",
      organizationId: "organization-1",
      principalId: "user-1",
      scopes: ["booking:read"],
      subjectKind: "USER",
    });
    const expired = await service.createApiCredential({
      expiresAt: new Date(Date.now() - 1_000),
      label: "expired",
      organizationId: "organization-1",
      principalId: "user-1",
      scopes: ["booking:read"],
      subjectKind: "USER",
    });
    const wrongOrganization = await captureRejectedOperation(async () => {
      await service.exchangeApiCredential({
        apiCredential: active.secret,
        organizationId: "organization-2",
      });
    });
    expect(wrongOrganization).toMatchObject({
      message: expect.stringContaining("API credential is invalid"),
    });
    const expiredCredential = await captureRejectedOperation(async () => {
      await service.exchangeApiCredential({
        apiCredential: expired.secret,
        organizationId: "organization-1",
      });
    });
    expect(expiredCredential).toMatchObject({
      message: expect.stringContaining("API credential is invalid"),
    });

    await service.revokeApiCredential({
      credentialId: active.credential.credentialId,
      organizationId: "organization-1",
      principalId: "user-1",
    });
    const revokedCredential = await captureRejectedOperation(async () => {
      await service.exchangeApiCredential({
        apiCredential: active.secret,
        organizationId: "organization-1",
      });
    });
    expect(revokedCredential).toMatchObject({
      message: expect.stringContaining("API credential is invalid"),
    });
    expect(audits.at(-1)).toMatchObject({
      action: "auth.api-credential.revoked",
      credentialId: active.credential.credentialId,
      organizationId: "organization-1",
      principalId: "user-1",
    });
    expectRawCredentialsAbsent(
      [active.secret, expired.secret],
      await dataSource.query(
        'SELECT * FROM "exchange_api_credential"',
      ) as unknown[],
      audits,
      await service.listApiCredentials({
        organizationId: "organization-1",
        principalId: "user-1",
      }),
      wrongOrganization,
      expiredCredential,
      revokedCredential,
    );
  });

  test("rejects exchange when the credential expires before recording its use", async () => {
    const credentials = dataSource.getRepository("ReserbaseApiCredential");
    const organizationId = "organization-1";
    const principalId = "user-1";
    const { service } = await createService(async () => {
      await credentials.update({ organizationId, principalId }, { expiresAt: new Date(0) });
      return 7;
    });
    const { credential, secret } = await service.createApiCredential({
      expiresAt: new Date(Date.now() + 60_000),
      label: "Expiring automation",
      organizationId,
      principalId,
      scopes: ["booking:read"],
      subjectKind: "USER",
    });
    await expect(service.exchangeApiCredential({ apiCredential: secret, organizationId }))
      .rejects.toThrow("API credential is invalid.");
    await expect(credentials.findOneByOrFail({ credentialId: credential.credentialId }))
      .resolves.toMatchObject({ lastUsedAt: null });
    expect(audits.map(({ action }) => action)).toEqual(["auth.api-credential.created"]);
  });

  test.each([
    ["expires", { expiresAt: new Date(0) }],
    ["changes organization", { organizationId: "organization-2" }],
    ["changes principal", { principalId: "service-1" }],
    ["is revoked", { revokedAt: new Date() }],
    ["is removed", undefined],
  ] as const)("checks current bearer credential state when it %s", async (
    _change,
    update,
  ) => {
    const { service } = await createService();
    const issued = await service.createApiCredential({
      expiresAt: new Date(Date.now() + 60 * 60 * 1_000),
      label: "live credential",
      organizationId: "organization-1",
      principalId: "user-1",
      scopes: ["booking:read"],
      subjectKind: "USER",
    });
    const { accessToken } = await service.exchangeApiCredential({
      apiCredential: issued.secret,
      organizationId: "organization-1",
    });
    const options = {
      audience: "https://api.reserbase.test",
      credentialProtectionKey,
      dataSource,
      issuer: "https://auth.reserbase.test",
      permissionVersion: async () => 7,
    };
    const primaryRunner = vi.spyOn(dataSource, "createQueryRunner");
    try {
      await expect(verifyBearerAccessToken(accessToken, options))
        .resolves.toMatchObject({
          organizationId: "organization-1",
          principalId: "user-1",
          sessionOrCredentialId: issued.credential.credentialId,
        });
      expect(primaryRunner).toHaveBeenCalledWith("master");
    } finally {
      primaryRunner.mockRestore();
    }

    const match = { credentialId: issued.credential.credentialId };
    const credentials = dataSource.getRepository("ReserbaseApiCredential");
    if (update === undefined) {
      await credentials.delete(match);
    } else {
      await credentials.update(match, update);
    }
    await expect(verifyBearerAccessToken(accessToken, options))
      .rejects.toThrow("API credential is invalid.");
  });

  test("accepts application passwords only for CalDAV Basic authentication", async () => {
    const { service } = await createService();
    const issued = await service.createApplicationPassword({
      label: "Phone calendar",
      organizationId: "organization-1",
      principalId: "user-1",
    });
    expect(issued.secret).toMatch(/^rb_cal_[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/u);
    expect(issued.credential.scopes).toEqual([
      "calendar:read",
      "calendar:write",
    ]);
    await expect(service.verifyCalDavBasic({
      applicationPassword: issued.secret,
      organizationId: "organization-1",
      principalId: "user-1",
    })).resolves.toMatchObject({
      organizationId: "organization-1",
      principalId: "user-1",
      scopes: ["calendar:read", "calendar:write"],
    });
    await expect(service.authenticateGeneralCredential({
      credential: issued.secret,
      organizationId: "organization-1",
    })).resolves.toBeUndefined();
    await expect(service.verifyCalDavBasic({
      applicationPassword: "primary-account-password",
      organizationId: "organization-1",
      principalId: "user-1",
    })).resolves.toBeUndefined();

    const expired = await service.createApplicationPassword({
      expiresAt: new Date(Date.now() - 1_000),
      label: "Expired calendar",
      organizationId: "organization-1",
      principalId: "user-1",
    });
    await expect(service.verifyCalDavBasic({
      applicationPassword: expired.secret,
      organizationId: "organization-1",
      principalId: "user-1",
    })).resolves.toBeUndefined();
    const passwords = dataSource.getRepository("ReserbaseApplicationPassword");
    await expect(passwords.findOneByOrFail({
      applicationPasswordId: expired.credential.applicationPasswordId,
    })).resolves.toMatchObject({ lastUsedAt: null });

    const rejected = await captureRejectedOperation(async () => {
      await service.exchangeApiCredential({
        apiCredential: issued.secret,
        organizationId: "organization-1",
      });
    });
    const rejectedExpired = await captureRejectedOperation(async () => {
      await service.exchangeApiCredential({
        apiCredential: expired.secret,
        organizationId: "organization-1",
      });
    });
    await service.revokeApplicationPassword({
      applicationPasswordId: issued.credential.applicationPasswordId,
      organizationId: "organization-1",
      principalId: "user-1",
    });
    await expect(service.verifyCalDavBasic({
      applicationPassword: issued.secret,
      organizationId: "organization-1",
      principalId: "user-1",
    })).resolves.toBeUndefined();
    const rows = await dataSource.query(
      'SELECT * FROM "exchange_application_password"',
    ) as unknown[];
    const managementReads = await service.listApplicationPasswords({
      organizationId: "organization-1",
      principalId: "user-1",
    });
    expectRawCredentialsAbsent(
      [issued.secret, expired.secret],
      rows,
      audits,
      managementReads,
      rejected,
      rejectedExpired,
    );
  });

  test("requires current CalDAV membership before recording credential use", async () => {
    const { service } = await createService();
    const organizationId = "organization-1";
    const principalId = "user-1";
    const issued = await service.createApplicationPassword({ label: "Desktop calendar", organizationId, principalId });
    const verify = () => service.verifyCalDavBasic({ applicationPassword: issued.secret, organizationId, principalId });
    const passwords = dataSource.getRepository("ReserbaseApplicationPassword");
    const findPassword = () => passwords.findOneByOrFail({ applicationPasswordId: issued.credential.applicationPasswordId });
    const memberships = dataSource.getRepository("ReserbaseMembership");
    const membership = { membershipId: "membership-user-1" };

    await memberships.update(membership, { state: "INACTIVE" });
    await expect(verify()).resolves.toBeUndefined();
    await expect(findPassword()).resolves.toMatchObject({ lastUsedAt: null });

    await memberships.update(membership, { state: "ACTIVE" });
    await expect(verify()).resolves.toMatchObject({ organizationId, principalId });
    await expect(findPassword()).resolves.toMatchObject({ lastUsedAt: expect.any(Date) });
  });

  test("rejects raw API credentials on general endpoints and application passwords at exchange", async () => {
    const { service } = await createService();
    const api = await service.createApiCredential({
      label: "automation",
      organizationId: "organization-1",
      principalId: "service-1",
      scopes: ["booking:read"],
      subjectKind: "SERVICE_PRINCIPAL",
    });
    const application = await service.createApplicationPassword({
      label: "Laptop",
      organizationId: "organization-1",
      principalId: "user-1",
    });
    await expect(service.authenticateGeneralCredential({
      credential: api.secret,
      organizationId: "organization-1",
    })).resolves.toBeUndefined();
    const rejected = await captureRejectedOperation(async () => {
      await service.exchangeApiCredential({
        apiCredential: application.secret,
        organizationId: "organization-1",
      });
    });
    expect(rejected).toMatchObject({
      message: expect.stringContaining("API credential is invalid"),
    });
    await expect(service.verifyCalDavBasic({
      applicationPassword: api.secret,
      organizationId: "organization-1",
      principalId: "service-1",
    })).resolves.toBeUndefined();
    expectRawCredentialsAbsent(
      [api.secret, application.secret],
      await dataSource.query(
        'SELECT * FROM "exchange_api_credential"',
      ) as unknown[],
      await dataSource.query(
        'SELECT * FROM "exchange_application_password"',
      ) as unknown[],
      audits,
      await service.listApiCredentials({
        organizationId: "organization-1",
        principalId: "service-1",
      }),
      await service.listApplicationPasswords({
        organizationId: "organization-1",
        principalId: "user-1",
      }),
      rejected,
    );
  });
});
