import {
  createHmac,
  randomBytes,
} from "node:crypto";

import { DataSource } from "typeorm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import {
  createDatabaseNamespace,
  createTypeOrmAuthCredentialRepository,
  runInTransaction,
  createReserbaseDataSourceConfiguration,
} from "../../typeorm/src/index.js";
import { runSqliteImmediateTransaction } from "../../typeorm/src/repositories/transaction.js";
import {
  PASSWORD_HASH_PARAMETERS,
  createAuthAdapter,
  createAuthInteractionService,
  createDefaultIdentityService,
  hashPassword,
  verifyPassword,
  type SecurityAuditEvent,
} from "../src/index.js";

function decodeBase32(value: string) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const character of value.replaceAll("=", "")) {
    const index = alphabet.indexOf(character);
    if (index === -1) {
      throw new TypeError("Invalid base32 value.");
    }
    bits += index.toString(2).padStart(5, "0");
  }
  const bytes: number[] = [];
  for (let offset = 0; offset + 8 <= bits.length; offset += 8) {
    bytes.push(Number.parseInt(bits.slice(offset, offset + 8), 2));
  }
  return Buffer.from(bytes);
}

function totpCode(secret: string, timestamp = Date.now()) {
  const counter = Math.floor(timestamp / 30_000);
  const counterBytes = Buffer.alloc(8);
  counterBytes.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", decodeBase32(secret))
    .update(counterBytes)
    .digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary = (
    ((digest[offset]! & 0x7f) << 24)
    | ((digest[offset + 1]! & 0xff) << 16)
    | ((digest[offset + 2]! & 0xff) << 8)
    | (digest[offset + 3]! & 0xff)
  );
  return String(binary % 1_000_000).padStart(6, "0");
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

describe("default credentials and sessions", () => {
  let dataSource: DataSource;
  let auditEvents: SecurityAuditEvent[];
  const credentialProtectionKey = randomBytes(32);

  beforeEach(async () => {
    auditEvents = [];
    const configuration = createReserbaseDataSourceConfiguration(
      createDatabaseNamespace({
        dialect: "sqlite",
        tablePrefix: "default_auth_",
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
    await dataSource.getRepository("ReserbaseOrganization").insert({
      organizationId: "organization-1",
      displayName: "Organization 1",
      state: "ACTIVE",
    });
    await dataSource.getRepository("ReserbaseOrganization").insert({
      organizationId: "organization-2",
      displayName: "Organization 2",
      state: "ACTIVE",
    });
    await dataSource.getRepository("ReserbasePrincipal").insert({
      principalId: "principal-1",
      kind: "principal",
    });
  });

  afterEach(async () => {
    if (dataSource.isInitialized) {
      await dataSource.destroy();
    }
  });

  test.each([
    { name: "a TypeORM transaction", runTransaction: runInTransaction },
    { name: "BEGIN IMMEDIATE", runTransaction: runSqliteImmediateTransaction },
  ])(
    "commits standalone revocations after an independent SQLite rollback with $name",
    async ({ runTransaction }) => {
      const identity = createDefaultIdentityService({ credentialProtectionKey, dataSource });
      const credentials = createTypeOrmAuthCredentialRepository(dataSource);
      const issueSession = () => identity.issueSession({
        expiresInSeconds: 300, permissionVersion: 1, principalId: "principal-1", source: "PASSWORD",
      });
      const first = await issueSession();
      const second = await issueSession();
      const entered = Promise.withResolvers<void>();
      const rollback = Promise.withResolvers<void>();
      const inventory = runTransaction(dataSource, async () => {
        entered.resolve();
        await rollback.promise;
        throw new Error("Inventory rollback");
      }).catch((error: unknown) => error);
      await entered.promise;
      const revocations = Promise.allSettled([
        identity.revokeSession({ sessionId: first.sessionId }),
        credentials.revokeSession(second.sessionId),
      ]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      rollback.resolve();
      expect(await inventory).toEqual(new Error("Inventory rollback"));
      expect(await revocations).toEqual([
        { status: "fulfilled", value: undefined },
        { status: "fulfilled", value: true },
      ]);
      expect((await identity.listSessions()).every(({ revokedAt }) => revokedAt !== null)).toBe(true);
    },
  );

  test("uses reviewed Argon2id parameters and never persists a password", async () => {
    expect(PASSWORD_HASH_PARAMETERS).toEqual({
      memoryCost: 19_456,
      parallelism: 1,
      timeCost: 2,
    });
    const encoded = await hashPassword("correct horse battery staple");
    expect(encoded).toMatch(
      /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/,
    );
    await expect(
      verifyPassword(encoded, "correct horse battery staple"),
    ).resolves.toBe(true);
    await expect(verifyPassword(encoded, "incorrect")).resolves.toBe(false);

    const service = createDefaultIdentityService({
      credentialProtectionKey,
      dataSource,
      audit: {
        async append(event) {
          auditEvents.push(event);
        },
      },
    });
    const rawPassword = `stage-4-password-${randomBytes(16).toString("hex")}`;
    await service.setPassword({
      principalId: "principal-1",
      password: rawPassword,
    });
    await expect(service.verifyPassword({
      principalId: "principal-1",
      password: rawPassword,
      rateLimitKey: "signin:principal-1:127.0.0.1",
    })).resolves.toBe(true);
    await expect(service.verifyPassword({
      principalId: "principal-1",
      password: "wrong",
      rateLimitKey: "signin:principal-1:127.0.0.1",
    })).resolves.toBe(false);

    const rows = await dataSource.query(
      'SELECT * FROM "default_auth_principal_credential"',
    ) as unknown[];
    const managementReads = {
      multiFactor: await service.readMultiFactor({
        principalId: "principal-1",
      }),
      sessions: await service.listSessions(),
      users: await service.listUsers(),
    };
    const rejected = await captureRejectedOperation(async () => {
      await service.setPassword({
        principalId: "missing-principal",
        password: rawPassword,
      });
    });
    expectRawCredentialsAbsent(
      [rawPassword],
      rows,
      auditEvents,
      managementReads,
      rejected,
    );
  });

  test.each([
    ["0.45.1", "m=19456,p=1,t=2"],
    ["0.45.2", "m=19456,t=2,p=1"],
  ])("authenticates a password persisted by Argon2 %s", async (_version, parameters) => {
    const password = "Reserbase continuity fixture";
    const persistedHash = `$argon2id$v=19$${parameters}`
      + "$cmVzZXJiYXNlLXRlc3QwMQ$DTNMPw+HfFOxuxFH+D74Pggc79w1r8AtI6Avj1Xp2vA";
    const service = createDefaultIdentityService({
      credentialProtectionKey,
      dataSource,
    });
    const principalId = "principal-1";
    const credentials = dataSource.getRepository("ReserbasePrincipalCredential");
    const credential = { principalId, kind: "PASSWORD" };
    await service.setPassword({ principalId, password });
    await credentials.update(credential, { secretHash: persistedHash });

    const rateLimitKey = "signin:principal-1:127.0.0.1";
    await expect(service.verifyPassword({
      principalId,
      password,
      rateLimitKey,
    })).resolves.toBe(true);
    await expect(service.verifyPassword({
      principalId,
      password: "wrong",
      rateLimitKey,
    })).resolves.toBe(false);
    await expect(credentials.findOneBy(credential)).resolves.toMatchObject({
      secretHash: persistedHash,
    });
  });

  test("resolves concurrent SQLite sessions and rejects revoked sessions", async () => {
    const service = createDefaultIdentityService({ credentialProtectionKey, dataSource });
    const issued = await service.issueSession({
      principalId: "principal-1",
      organizationId: "organization-1",
      source: "PASSWORD",
      permissionVersion: 4,
      expiresInSeconds: 300,
    });
    const resolve = () => service.resolveSession({
      token: issued.token,
      currentPermissionVersion: 4,
      organizationId: "organization-1",
    });
    const concurrent = await Promise.allSettled(Array.from({ length: 10 }, resolve));
    expect(concurrent).toEqual(Array.from({ length: 10 }, () => ({
      status: "fulfilled",
      value: expect.objectContaining({ sessionId: issued.sessionId }),
    })));
    await service.revokeSession({ sessionId: issued.sessionId });
    await expect(Promise.all(Array.from({ length: 10 }, resolve)))
      .resolves.toEqual(Array.from({ length: 10 }, () => undefined));
    const expired = await service.issueSession({
      principalId: "principal-1",
      organizationId: "organization-1",
      source: "PASSWORD",
      permissionVersion: 4,
      expiresInSeconds: 300,
    });
    await dataSource.getRepository("ReserbaseAuthSession").update(
      { sessionId: expired.sessionId },
      { expiresAt: new Date("2000-01-01T00:00:00.000Z") },
    );
    await expect(service.resolveSession({ token: expired.token })).resolves.toBeUndefined();
  });

  test("uses the database clock for recent sessions and ends recovery authority after a reset", async () => {
    const service = createDefaultIdentityService({ credentialProtectionKey, dataSource });
    const parameters = {
      principalId: "principal-1",
      permissionVersion: 0,
      expiresInSeconds: 300,
    };
    const recent = await service.issueSession({ ...parameters, source: "PASSWORD" });
    await expect(service.resolveRecentSession({ token: recent.token }))
      .resolves.toMatchObject({ sessionId: recent.sessionId, source: "PASSWORD" });

    await dataSource.getRepository("ReserbaseAuthSession").update(
      { sessionId: recent.sessionId },
      { createdAt: new Date("2000-01-01T00:00:00.000Z") },
    );
    await expect(service.resolveSession({ token: recent.token }))
      .resolves.toMatchObject({ sessionId: recent.sessionId });
    await expect(service.resolveRecentSession({ token: recent.token }))
      .resolves.toBeUndefined();

    const recovery = await service.issueSession({ ...parameters, source: "RECOVERY" });
    await expect(service.resolveRecentSession({ token: recovery.token }))
      .resolves.toMatchObject({ sessionId: recovery.sessionId, source: "RECOVERY" });
    const authenticator = await service.enrollTotp({
      accountLabel: parameters.principalId,
      issuer: "Reserbase",
      principalId: parameters.principalId,
    });
    await expect(service.verifyTotp({
      code: totpCode(authenticator.secret),
      principalId: parameters.principalId,
    })).resolves.toBe(true);
    await service.issueRecoveryCodes({ count: 2, principalId: parameters.principalId });
    await service.resetPassword({
      password: "new account password",
      principalId: parameters.principalId,
      interactiveSession: { sessionId: recovery.sessionId, source: "RECOVERY" },
    });
    await expect(service.resolveRecentSession({ token: recovery.token }))
      .resolves.toBeUndefined();
    await expect(service.verifyPassword({
      password: "new account password",
      principalId: parameters.principalId,
      rateLimitKey: "account-recovery",
    })).resolves.toBe(true);
    await expect(service.hasActiveTotp({ principalId: parameters.principalId }))
      .resolves.toBe(true);
    await expect(service.readMultiFactor({ principalId: parameters.principalId }))
      .resolves.toMatchObject({ recoveryCodesRemaining: 2 });
  });

  test("issues hashed sessions, enforces organization context, and revokes password sessions on reset", async () => {
    const service = createDefaultIdentityService({
      credentialProtectionKey,
      dataSource,
      audit: {
        async append(event) {
          auditEvents.push(event);
        },
      },
    });
    const initialPassword =
      `stage-4-initial-${randomBytes(16).toString("hex")}`;
    const replacementPassword =
      `stage-4-reset-${randomBytes(16).toString("hex")}`;
    await service.setPassword({
      principalId: "principal-1",
      password: initialPassword,
    });
    const issued = await service.issueSession({
      principalId: "principal-1",
      organizationId: "organization-1",
      source: "PASSWORD",
      permissionVersion: 4,
      expiresInSeconds: 300,
    });
    expect(issued.token).not.toBe(issued.sessionId);
    await expect(service.resolveSession({
      token: issued.token,
      currentPermissionVersion: 4,
    })).resolves.toMatchObject({
      principalId: "principal-1",
      organizationId: "organization-1",
      sessionId: issued.sessionId,
      permissionVersion: 4,
      source: "PASSWORD",
    });
    await expect(service.resolveSession({
      token: issued.token,
      currentPermissionVersion: 5,
    })).resolves.toBeUndefined();
    await expect(service.resolveSession({
      token: issued.token,
      currentPermissionVersion: 4,
      organizationId: "organization-2",
    })).resolves.toBeUndefined();

    await service.resetPassword({
      principalId: "principal-1",
      password: replacementPassword,
    });
    await expect(service.resolveSession({
      token: issued.token,
      currentPermissionVersion: 4,
    })).resolves.toBeUndefined();

    const credentialRows = await dataSource.query(
      'SELECT * FROM "default_auth_principal_credential"',
    ) as unknown[];
    const sessionRows = await dataSource.query(
      'SELECT * FROM "default_auth_auth_session"',
    ) as unknown[];
    const managementReads = {
      multiFactor: await service.readMultiFactor({
        principalId: "principal-1",
      }),
      sessions: await service.listSessions(),
      users: await service.listUsers(),
    };
    const rejected = await captureRejectedOperation(async () => {
      await service.resetPassword({
        principalId: "missing-principal",
        password: replacementPassword,
      });
    });
    expectRawCredentialsAbsent(
      [initialPassword, replacementPassword, issued.token],
      credentialRows,
      sessionRows,
      auditEvents,
      managementReads,
      rejected,
    );
  });

  test("resolves host-prefixed browser session cookies before the legacy cookie", async () => {
    const adapter = createAuthAdapter({
      credentialProtectionKey,
      dataSource,
      issuer: "https://booking.example.test/api/reserbase/auth",
      publicClients: [],
    });
    const issued = await adapter.identity.issueSession({
      principalId: "principal-1",
      source: "PASSWORD",
      permissionVersion: 0,
      expiresInSeconds: 300,
    });
    await expect(adapter.resolve(new Request(
      "https://booking.example.test/api/reserbase/v1/me",
      {
        headers: {
          cookie: "reserbase_session=invalid-legacy-value; "
            + `__Host-reserbase_session=${issued.token}`,
        },
      },
    ))).resolves.toMatchObject({
      principal: {
        kind: "principal",
        principalId: "principal-1",
      },
      sessionId: issued.sessionId,
    });
  });

  test("resolves the browser session cookie issued by the Next helper", async () => {
    const adapter = createAuthAdapter({
      credentialProtectionKey,
      dataSource,
      issuer: "https://booking.example.test/api/reserbase/auth",
      publicClients: [],
    });
    const issued = await adapter.identity.issueSession({
      principalId: "principal-1",
      source: "PASSWORD",
      permissionVersion: 0,
      expiresInSeconds: 300,
    });
    await expect(adapter.resolve(new Request(
      "https://booking.example.test/api/reserbase/v1/me",
      { headers: { cookie: `__Host-reserbase.session=${issued.token}` } },
    ))).resolves.toMatchObject({
      principal: { kind: "principal", principalId: "principal-1" },
      sessionId: issued.sessionId,
    });
  });

  test.each(["Bearer", "bearer invalid-token", "Bearer invalid.access.token"])(
    "requires an explicit bearer credential to authenticate on its own (%s)",
    async (authorization) => {
      const adapter = createAuthAdapter({
        credentialProtectionKey,
        dataSource,
        issuer: "https://booking.example.test/api/reserbase/auth",
        publicClients: [],
      });
      const issued = await adapter.identity.issueSession({
        principalId: "principal-1",
        source: "PASSWORD",
        permissionVersion: 0,
        expiresInSeconds: 300,
      });
      await expect(adapter.resolve(new Request(
        "https://booking.example.test/api/reserbase/v1/me",
        {
          headers: { authorization, cookie: `__Host-reserbase_session=${issued.token}` },
        },
      ))).resolves.toEqual({
        principal: { kind: "anonymous" },
        permissions: [],
      });
    },
  );

  test("pages system users and sessions with stable continuations", async () => {
    const service = createDefaultIdentityService({ credentialProtectionKey, dataSource });
    await service.createUser({ principalId: "principal-2" });
    const firstUsers = await service.listUserPage({ limit: 1, cursor: null });
    expect(firstUsers).toMatchObject({
      items: [{ principalId: "principal-1" }],
      nextCursor: expect.any(String),
    });
    await expect(service.listUserPage({ limit: 1, cursor: firstUsers.nextCursor }))
      .resolves.toMatchObject({ items: [{ principalId: "principal-2" }], nextCursor: null });

    const sessionIds = new Set<string>();
    for (const principalId of ["principal-1", "principal-2"]) {
      const { sessionId } = await service.issueSession({
        principalId, source: "PASSWORD", permissionVersion: 0, expiresInSeconds: 300,
      });
      sessionIds.add(sessionId);
    }
    const firstSessions = await service.listSessionPage({ limit: 1, cursor: null });
    expect(firstSessions.items).toHaveLength(1);
    expect(firstSessions.nextCursor).toEqual(expect.any(String));
    const remainingSessions = await service.listSessionPage({
      limit: 1, cursor: firstSessions.nextCursor,
    });
    expect(remainingSessions.items).toHaveLength(1);
    expect(remainingSessions.nextCursor).toBeNull();
    expect(new Set([...firstSessions.items, ...remainingSessions.items].map(({ sessionId }) => (
      sessionId
    )))).toEqual(sessionIds);
  });

  test("returns safe user, session, and multi-factor administration metadata", async () => {
    const service = createDefaultIdentityService({
      credentialProtectionKey,
      dataSource,
    });
    await expect(service.createUser({
      principalId: "principal-2",
    })).resolves.toEqual({
      kind: "principal",
      principalId: "principal-2",
    });
    await expect(service.listUsers()).resolves.toEqual([
      { kind: "principal", principalId: "principal-1" },
      { kind: "principal", principalId: "principal-2" },
    ]);
    const session = await service.issueSession({
      principalId: "principal-2",
      source: "PASSWORD",
      permissionVersion: 0,
      expiresInSeconds: 300,
    });
    const sessions = await service.listSessions();
    expect(sessions).toEqual([
      expect.objectContaining({
        principalId: "principal-2",
        sessionId: session.sessionId,
        revokedAt: null,
      }),
    ]);
    expect(JSON.stringify(sessions)).not.toContain(session.token);
    await expect(service.readMultiFactor({
      principalId: "principal-2",
    })).resolves.toEqual({
      principalId: "principal-2",
      recoveryCodesRemaining: 0,
      totpEnabled: false,
    });
    await service.revokeSession({ sessionId: session.sessionId });
    await expect(service.listSessions()).resolves.toEqual([
      expect.objectContaining({ revokedAt: expect.any(String) }),
    ]);
  });

  test("keeps the current authenticator and backup codes until one replacement commits", async () => {
    const identity = createDefaultIdentityService({ credentialProtectionKey, dataSource });
    const principalId = "principal-1";
    const password = "fixture password for MFA";
    await identity.setPassword({ password, principalId });
    const old = await identity.enrollTotp({
      accountLabel: principalId, issuer: "Reserbase", principalId,
    });
    await expect(identity.verifyTotp({ code: totpCode(old.secret), principalId }))
      .resolves.toBe(true);
    const [signInCode, spareCode] = await identity.issueRecoveryCodes({ count: 2, principalId });
    const interaction = createAuthInteractionService({
      identity,
      interactionBasePath: "/auth/interactions",
      permissionVersion: async () => 0,
    });
    const session = await interaction.signIn({
      password, principalId, rateLimitKey: "mfa-sign-in", verificationCode: signInCode,
    });
    expect(session?.factorProof).toEqual(expect.any(String));
    const sessionId = session!.sessionId;
    const begin = { issuer: "Reserbase", principalId, sessionId };
    const abandoned = await identity.beginInteractiveTotp({ ...begin, accountProof: spareCode });
    expect(abandoned?.challenge).toEqual(expect.any(String));
    const replacement = await identity.beginInteractiveTotp({ ...begin, factorProof: session!.factorProof });
    expect(replacement?.challenge).toEqual(expect.any(String));
    await expect(identity.confirmInteractiveTotp({
      principalId, sessionId, challenge: replacement!.challenge, code: "12345",
    })).resolves.toBeUndefined();
    await expect(identity.readMultiFactor({ principalId }))
      .resolves.toMatchObject({ totpEnabled: true, recoveryCodesRemaining: 1 });

    const first = { challenge: abandoned!.challenge, code: totpCode(abandoned!.secret) };
    const second = { challenge: replacement!.challenge, code: totpCode(replacement!.secret) };
    const outcomes = await Promise.all([first, second].map((candidate) => (
      identity.confirmInteractiveTotp({ principalId, sessionId, ...candidate })
    )));
    expect(outcomes.filter((codes) => codes !== undefined)).toHaveLength(1);
    expect(outcomes.find((codes) => codes !== undefined)).toHaveLength(10);
    await expect(identity.readMultiFactor({ principalId }))
      .resolves.toMatchObject({ totpEnabled: true, recoveryCodesRemaining: 10 });
    await expect(identity.beginInteractiveTotp({ ...begin, factorProof: session!.factorProof }))
      .resolves.toBeUndefined();
  });

  test("uses a final backup code for sign-in and finishes replacement with the bound factor proof", async () => {
    const identity = createDefaultIdentityService({ credentialProtectionKey, dataSource });
    const principalId = "principal-1";
    const password = "fixture password for MFA";
    await identity.setPassword({ password, principalId });
    const active = await identity.enrollTotp({
      accountLabel: principalId, issuer: "Reserbase", principalId,
    });
    await expect(identity.verifyTotp({ code: totpCode(active.secret), principalId }))
      .resolves.toBe(true);
    const [lastCode] = await identity.issueRecoveryCodes({ count: 1, principalId });
    await expect(identity.issueInteractivePasswordSession({
      expiresInSeconds: 0,
      password,
      permissionVersion: 0,
      principalId,
      rateLimitKey: "mfa-sign-in",
      verificationCode: lastCode,
    })).rejects.toThrow("Session expiry is invalid.");
    await expect(identity.readMultiFactor({ principalId }))
      .resolves.toMatchObject({ recoveryCodesRemaining: 1 });
    const interaction = createAuthInteractionService({
      identity,
      interactionBasePath: "/auth/interactions",
      permissionVersion: async () => 0,
    });
    const session = await interaction.signIn({
      password, principalId, rateLimitKey: "mfa-sign-in", verificationCode: lastCode,
    });
    const begin = {
      issuer: "Reserbase", principalId, sessionId: session!.sessionId, factorProof: session!.factorProof,
    };
    const enrollment = await identity.beginInteractiveTotp(begin);
    expect(enrollment).toBeDefined();
    await expect(identity.confirmInteractiveTotp({
      principalId,
      sessionId: begin.sessionId,
      challenge: enrollment!.challenge,
      code: totpCode(enrollment!.secret),
    })).resolves.toHaveLength(10);
  });

  test("encrypts TOTP seeds, rejects replay, and consumes hashed recovery codes once", async () => {
    const service = createDefaultIdentityService({
      credentialProtectionKey,
      dataSource,
      audit: {
        async append(event) {
          auditEvents.push(event);
        },
      },
    });
    const enrollment = await service.enrollTotp({
      principalId: "principal-1",
      issuer: "Reserbase",
      accountLabel: "principal-1",
    });
    expect(enrollment.uri).toContain("otpauth://totp/");
    expect(enrollment.uri).toContain(
      `secret=${enrollment.secret}`,
    );
    const code = totpCode(enrollment.secret);
    await expect(service.verifyTotp({
      principalId: "principal-1",
      code,
    })).resolves.toBe(true);
    await expect(service.enrollTotp({
      principalId: "principal-1",
      issuer: "Reserbase",
      accountLabel: "principal-1",
      requireInactive: true,
    })).rejects.toThrow("An active authenticator is already enrolled.");
    await expect(service.hasActiveTotp({ principalId: "principal-1" })).resolves.toBe(true);
    await expect(service.verifyTotp({
      principalId: "principal-1",
      code,
    })).resolves.toBe(false);

    const recovery = await service.issueRecoveryCodes({
      principalId: "principal-1",
      count: 4,
    });
    expect(recovery).toHaveLength(4);
    expect(new Set(recovery).size).toBe(4);
    await expect(service.consumeRecoveryCode({
      principalId: "principal-1",
      code: recovery[0]!,
      rateLimitKey: "recovery:principal-1:127.0.0.1",
    })).resolves.toBe(true);
    await expect(service.consumeRecoveryCode({
      principalId: "principal-1",
      code: recovery[0]!,
      rateLimitKey: "recovery:principal-1:127.0.0.1",
    })).resolves.toBe(false);

    const stored = await dataSource.query(
      'SELECT * FROM "default_auth_principal_credential"',
    ) as unknown[];
    const storedRecovery = await dataSource.query(
      'SELECT * FROM "default_auth_recovery_code"',
    ) as unknown[];
    expect(JSON.stringify(stored)).not.toContain(enrollment.secret);
    for (const rawCode of recovery) {
      expect(JSON.stringify(storedRecovery)).not.toContain(rawCode);
      expect(JSON.stringify(auditEvents)).not.toContain(rawCode);
    }

    const wrongKeyService = createDefaultIdentityService({
      credentialProtectionKey: randomBytes(32),
      dataSource,
    });
    const rejected = await captureRejectedOperation(async () => {
      await wrongKeyService.verifyTotp({
        principalId: "principal-1",
        code: totpCode(enrollment.secret),
      });
    });
    expect(rejected).toMatchObject({
      message: expect.stringContaining(
        "Credential protection key does not match",
      ),
    });
    expectRawCredentialsAbsent(
      [enrollment.secret, ...recovery],
      stored,
      storedRecovery,
      auditEvents,
      await service.readMultiFactor({ principalId: "principal-1" }),
      rejected,
    );

    await service.resetMultiFactor({ principalId: "principal-1" });
    await expect(service.consumeRecoveryCode({
      principalId: "principal-1",
      code: recovery[1]!,
      rateLimitKey: "recovery:principal-1:127.0.0.1",
    })).resolves.toBe(false);
    expect(auditEvents.at(-1)).toMatchObject({
      action: "auth.mfa.reset",
      principalId: "principal-1",
    });
  });
});
