import {
  randomBytes,
  randomUUID,
} from "node:crypto";

import {
  IsNull,
  MoreThan,
  type DataSource,
  type EntityManager,
  type Repository,
} from "typeorm";

import {
  createCredentialProtectionContext,
  credentialDigest,
  protectCredential,
  unprotectCredential,
} from "./credentials/credential-protection.js";
import {
  hashPassword,
  verifyPassword as verifyEncodedPassword,
} from "./credentials/password.js";
import {
  createRecoveryCode,
  validateRecoveryCode,
} from "./credentials/recovery-code.js";
import {
  createTotpSecret,
  createTotpUri,
  encodeBase32,
  totpCounter,
  verifyTotpCode,
} from "./credentials/totp.js";
import {
  recentInteractiveSessionSeconds,
  requirePermissionVersion,
  requireSessionSource,
  type DefaultSessionSource,
  type IssuedSession,
  type ResolvedDefaultSession,
} from "./sessions/session-service.js";

const principalCredentialEntityName = "ReserbasePrincipalCredential";
const authSessionEntityName = "ReserbaseAuthSession";
const recoveryCodeEntityName = "ReserbaseRecoveryCode";
const maximumIdentifierCharacters = 64;
const maximumRateLimitKeyCharacters = 255;
const totpEnrollmentPurpose = "interactive-totp-enrollment";
const totpSessionProofPurpose = "interactive-totp-session-proof";
const maximumTotpChallengeLength = 2_048;
const identityWriteTails = new WeakMap<DataSource, Promise<unknown>>();

type TotpFactorProof = Readonly<{
  expiresAt: number;
  generation: string | null;
  principalId: string;
}>;

type TotpEnrollmentChallenge = TotpFactorProof & Readonly<{
  recoveryHash?: string;
  secret: string;
}>;

async function runIdentityTransaction<T>(
  dataSource: DataSource,
  operation: (manager: EntityManager) => Promise<T>,
) {
  if (dataSource.options.type !== "better-sqlite3") return dataSource.transaction(operation);
  // SQLite's TypeORM driver shares one QueryRunner on this data source.
  // Queue identity writes so independent requests cannot enter its transaction.
  const previous = identityWriteTails.get(dataSource) ?? Promise.resolve();
  const pending = previous.then(() => dataSource.transaction(operation));
  const settled = pending.catch(() => undefined);
  identityWriteTails.set(dataSource, settled);
  try {
    return await pending;
  } finally {
    if (identityWriteTails.get(dataSource) === settled) identityWriteTails.delete(dataSource);
  }
}

type PrincipalCredentialRow = {
  credentialId: string;
  principalId: string;
  kind: "PASSWORD" | "TOTP";
  secretHash: string | null;
  protectedSecret: string | null;
  protectionKeyId: string | null;
  status: "PENDING" | "ACTIVE" | "REVOKED";
  lastUsedCounter: number | null;
  createdAt: Date;
  updatedAt: Date;
  revokedAt: Date | null;
};

type AuthSessionRow = {
  sessionId: string;
  sessionKey: string;
  principalId: string;
  organizationId: string | null;
  source: DefaultSessionSource;
  permissionVersion: number;
  createdAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
};

type RecoveryCodeRow = {
  recoveryCodeId: string;
  principalId: string;
  codeHash: string;
  createdAt: Date;
  usedAt: Date | null;
  revokedAt: Date | null;
};

type PrincipalRow = {
  principalId: string;
  kind: string;
};

export type SecurityAuditEvent = Readonly<{
  action:
    | "auth.password.changed"
    | "auth.password.reset"
    | "auth.session.issued"
    | "auth.session.revoked"
    | "auth.totp.enrolled"
    | "auth.totp.replaced"
    | "auth.recovery.issued"
    | "auth.recovery.used"
    | "auth.mfa.reset"
    | "auth.user.created";
  credentialId?: string;
  principalId: string;
  sessionId?: string;
}>;

export interface SecurityAuditSink {
  append(event: SecurityAuditEvent): Promise<void>;
}

export interface CreateDefaultIdentityServiceOptions {
  readonly credentialProtectionKey: Uint8Array;
  readonly dataSource: DataSource;
  readonly audit?: SecurityAuditSink;
}

function requireIdentifier(value: unknown, name: string) {
  if (
    typeof value !== "string"
    || value.trim().length === 0
    || Array.from(value).length > maximumIdentifierCharacters
  ) {
    throw new TypeError(`${name} is invalid.`);
  }
  return value;
}

function requireRateLimitKey(value: unknown) {
  if (
    typeof value !== "string"
    || value.trim().length === 0
    || Array.from(value).length > maximumRateLimitKeyCharacters
  ) {
    throw new TypeError("Rate-limit key is invalid.");
  }
  return value;
}

function optionalOrganizationId(value: unknown) {
  return value === undefined
    ? undefined
    : requireIdentifier(value, "Organization identifier");
}

async function databaseTime(manager: EntityManager) {
  if (manager.connection.options.type === "mysql") {
    const rows = await manager.query(
      "SELECT ROUND(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000) AS current_time_ms",
    ) as Array<{ current_time_ms: unknown }>;
    const milliseconds = Number(rows[0]?.current_time_ms);
    if (!Number.isSafeInteger(milliseconds)) {
      throw new TypeError("Database time is invalid.");
    }
    return new Date(milliseconds);
  }
  const query = manager.connection.options.type === "postgres"
    ? `SELECT CURRENT_TIMESTAMP AS "current_time"`
    : "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS current_time";
  const rows = await manager.query(query) as Array<{ current_time: unknown }>;
  const value = rows[0]?.current_time;
  const timestamp = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(timestamp.getTime())) {
    throw new TypeError("Database time is invalid.");
  }
  return timestamp;
}

function freezeAuditEvent(event: SecurityAuditEvent) {
  return Object.freeze({ ...event });
}

export function createDefaultIdentityService(
  options: CreateDefaultIdentityServiceOptions,
) {
  const protection = createCredentialProtectionContext(
    options.credentialProtectionKey,
  );

  async function audit(event: SecurityAuditEvent) {
    await options.audit?.append(freezeAuditEvent(event));
  }

  async function readIdentityPrimary<T>(read: (manager: EntityManager) => Promise<T>) {
    if (options.dataSource.options.type === "better-sqlite3") return read(options.dataSource.manager);
    const runner = options.dataSource.createQueryRunner("master");
    try {
      return await read(runner.manager);
    } finally {
      await runner.release();
    }
  }

  const identityLock = options.dataSource.options.type === "better-sqlite3"
    ? {}
    : { lock: { mode: "pessimistic_write" as const } };

  async function lockPrincipal(manager: EntityManager, principalId: string) {
    const principal = await manager.getRepository<PrincipalRow>("ReserbasePrincipal")
      .findOne({ where: { principalId }, ...identityLock });
    return principal !== null;
  }

  async function storeSession(
    manager: EntityManager,
    input: Readonly<{
      expiresInSeconds: number;
      organizationId?: string;
      permissionVersion: number;
      principalId: string;
      source: DefaultSessionSource;
    }>,
    createdAt: Date,
  ): Promise<IssuedSession> {
    if (
      !Number.isSafeInteger(input.expiresInSeconds)
      || input.expiresInSeconds < 1
      || input.expiresInSeconds > 2_592_000
    ) throw new TypeError("Session expiry is invalid.");
    const sessionId = randomUUID();
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(createdAt.getTime() + input.expiresInSeconds * 1_000);
    await manager.getRepository<AuthSessionRow>(authSessionEntityName).insert({
      sessionId,
      sessionKey: credentialDigest(protection, "session", token),
      principalId: input.principalId,
      organizationId: input.organizationId ?? null,
      source: input.source,
      permissionVersion: input.permissionVersion,
      createdAt,
      expiresAt,
      revokedAt: null,
    });
    return Object.freeze({ expiresAt: expiresAt.toISOString(), sessionId, token });
  }

  async function consumeRecoveryProof(
    manager: EntityManager,
    principalId: string,
    codeHash: string,
    now: Date,
  ) {
    const consumed = await manager.getRepository<RecoveryCodeRow>(recoveryCodeEntityName)
      .update({ principalId, codeHash, usedAt: IsNull(), revokedAt: IsNull() }, { usedAt: now });
    return consumed.affected === 1;
  }

  async function setPassword(input: Readonly<{
    password: string;
    principalId: string;
  }>, action: "auth.password.changed" | "auth.password.reset" = "auth.password.changed") {
    const principalId = requireIdentifier(
      input.principalId,
      "Principal identifier",
    );
    const secretHash = await hashPassword(input.password);
    const credentialId = await runIdentityTransaction(options.dataSource, async (manager) => {
      const repository = manager.getRepository<PrincipalCredentialRow>(
        principalCredentialEntityName,
      );
      const now = await databaseTime(manager);
      const existing = await repository.findOne({
        where: { principalId, kind: "PASSWORD" },
      });
      if (existing === null) {
        const newCredentialId = randomUUID();
        await repository.insert({
          credentialId: newCredentialId,
          principalId,
          kind: "PASSWORD",
          secretHash,
          protectedSecret: null,
          protectionKeyId: null,
          status: "ACTIVE",
          lastUsedCounter: null,
          createdAt: now,
          updatedAt: now,
          revokedAt: null,
        });
        return newCredentialId;
      }
      await repository.update(
        { credentialId: existing.credentialId },
        {
          secretHash,
          status: "ACTIVE",
          updatedAt: now,
          revokedAt: null,
        },
      );
      return existing.credentialId;
    });
    await audit({ action, credentialId, principalId });
  }

  async function revokePasswordSessions(
    manager: EntityManager,
    principalId: string,
  ) {
    const now = await databaseTime(manager);
    await manager.getRepository<AuthSessionRow>(authSessionEntityName)
      .createQueryBuilder()
      .update()
      .set({ revokedAt: now })
      .where("principal_id = :principalId", { principalId })
      .andWhere("source = :source", { source: "PASSWORD" })
      .andWhere("revoked_at IS NULL")
      .execute();
  }

  async function storeRecoveryCodes(
    manager: EntityManager,
    principalId: string,
    codes: readonly string[],
    now: Date,
  ) {
    const repository = manager.getRepository<RecoveryCodeRow>(recoveryCodeEntityName);
    await repository.update(
      { principalId, usedAt: IsNull(), revokedAt: IsNull() },
      { revokedAt: now },
    );
    await repository.insert(codes.map((code) => ({
      recoveryCodeId: randomUUID(),
      principalId,
      codeHash: credentialDigest(protection, "recovery-code", code),
      createdAt: now,
      usedAt: null,
      revokedAt: null,
    })));
  }

  function totpGeneration(credential: PrincipalCredentialRow | null) {
    if (credential === null || credential.protectedSecret === null) return null;
    return credentialDigest(
      protection,
      "totp-generation",
      `${credential.status}:${credential.protectedSecret}`,
    );
  }

  async function acceptTotpCode(
    repository: Repository<PrincipalCredentialRow>,
    row: PrincipalCredentialRow,
    code: string,
    now: Date,
  ) {
    if (row.protectedSecret === null || row.protectionKeyId === null) return false;
    const secret = unprotectCredential(
      protection, "totp", row.credentialId, row.protectionKeyId, row.protectedSecret,
    );
    let counter: number | undefined;
    try {
      counter = verifyTotpCode(secret, code, totpCounter(now));
    } finally {
      secret.fill(0);
    }
    if (counter === undefined || (row.lastUsedCounter !== null && counter <= row.lastUsedCounter)) {
      return false;
    }
    const updated = await repository.createQueryBuilder().update().set({
      lastUsedCounter: counter,
      status: "ACTIVE",
      updatedAt: now,
    })
      .where("credential_id = :credentialId", { credentialId: row.credentialId })
      .andWhere("(last_used_counter IS NULL OR last_used_counter < :counter)", { counter })
      .andWhere("revoked_at IS NULL")
      .andWhere("status = :status", { status: row.status })
      .andWhere("protected_secret = :protectedSecret", { protectedSecret: row.protectedSecret })
      .execute();
    return updated.affected === 1;
  }

  function sealTotpEnvelope(
    purpose: string,
    sessionId: string,
    payload: TotpFactorProof | TotpEnrollmentChallenge,
  ) {
    const plaintext = Buffer.from(JSON.stringify(payload));
    try {
      return protectCredential(protection, purpose, sessionId, plaintext);
    } finally {
      plaintext.fill(0);
    }
  }

  function openTotpEnvelope<T extends TotpFactorProof>(
    purpose: string,
    sessionId: string,
    envelope: string,
  ): T | undefined {
    if (envelope.length > maximumTotpChallengeLength) return undefined;
    try {
      const plaintext = unprotectCredential(
        protection, purpose, sessionId, protection.protectionKeyId, envelope,
      );
      try {
        return JSON.parse(plaintext.toString("utf8")) as T;
      } finally {
        plaintext.fill(0);
      }
    } catch {
      return undefined;
    }
  }

  function recentPasswordSession(
    input: Readonly<{ principalId: string; sessionId: string }>,
    now: Date,
  ) {
    return {
      principalId: input.principalId,
      sessionId: input.sessionId,
      source: "PASSWORD" as const,
      revokedAt: IsNull(),
      expiresAt: MoreThan(now),
      createdAt: MoreThan(new Date(now.getTime() - recentInteractiveSessionSeconds * 1_000)),
    };
  }

  const service = {
    async listUsers() {
      const rows = await options.dataSource.getRepository<PrincipalRow>(
        "ReserbasePrincipal",
      ).find({ order: { principalId: "ASC" } });
      return Object.freeze(rows.map((row) => Object.freeze({
        kind: row.kind,
        principalId: row.principalId,
      })));
    },

    async createUser(input: Readonly<{ principalId: string }>) {
      const principalId = requireIdentifier(
        input.principalId,
        "Principal identifier",
      );
      await options.dataSource.getRepository<PrincipalRow>(
        "ReserbasePrincipal",
      ).insert({ kind: "principal", principalId });
      await audit({ action: "auth.user.created", principalId });
      return Object.freeze({ kind: "principal", principalId });
    },

    async setPassword(input: Readonly<{
      password: string;
      principalId: string;
    }>) {
      await setPassword(input);
    },

    async resetPassword(input: Readonly<{
      password: string;
      principalId: string;
      interactiveSession?: Readonly<{
        sessionId: string;
        source: "PASSWORD" | "RECOVERY";
      }>;
    }>) {
      const principalId = requireIdentifier(
        input.principalId,
        "Principal identifier",
      );
      const secretHash = await hashPassword(input.password);
      const credentialId = await runIdentityTransaction(options.dataSource, async (manager) => {
        const repository = manager.getRepository<PrincipalCredentialRow>(
          principalCredentialEntityName,
        );
        const now = await databaseTime(manager);
        if (input.interactiveSession !== undefined) {
          const oldestRecentAuthentication = new Date(
            now.getTime() - recentInteractiveSessionSeconds * 1_000,
          );
          const consumed = await manager.getRepository<AuthSessionRow>(authSessionEntityName)
            .update({
              sessionId: input.interactiveSession.sessionId,
              principalId,
              source: input.interactiveSession.source,
              revokedAt: IsNull(),
              expiresAt: MoreThan(now),
              createdAt: MoreThan(oldestRecentAuthentication),
            }, { revokedAt: now });
          if (consumed.affected !== 1) throw new TypeError("Interactive session is unavailable.");
        }
        const existing = await repository.findOne({
          where: { principalId, kind: "PASSWORD" },
        });
        const credentialId = existing?.credentialId ?? randomUUID();
        if (existing === null) {
          await repository.insert({
            credentialId,
            principalId,
            kind: "PASSWORD",
            secretHash,
            protectedSecret: null,
            protectionKeyId: null,
            status: "ACTIVE",
            lastUsedCounter: null,
            createdAt: now,
            updatedAt: now,
            revokedAt: null,
          });
        } else {
          await repository.update(
            { credentialId },
            {
              secretHash,
              status: "ACTIVE",
              updatedAt: now,
              revokedAt: null,
            },
          );
        }
        await revokePasswordSessions(manager, principalId);
        return credentialId;
      });
      await audit({
        action: "auth.password.reset",
        credentialId,
        principalId,
      });
    },

    async verifyPassword(input: Readonly<{
      password: string;
      principalId: string;
      rateLimitKey: string;
    }>) {
      const principalId = requireIdentifier(
        input.principalId,
        "Principal identifier",
      );
      requireRateLimitKey(input.rateLimitKey);
      const row = await options.dataSource
        .getRepository<PrincipalCredentialRow>(principalCredentialEntityName)
        .findOne({
          where: {
            principalId,
            kind: "PASSWORD",
            status: "ACTIVE",
            revokedAt: IsNull(),
          },
        });
      return row?.secretHash === null || row?.secretHash === undefined
        ? false
        : verifyEncodedPassword(row.secretHash, input.password);
    },

    async issueSession(input: Readonly<{
      expiresInSeconds: number;
      organizationId?: string;
      permissionVersion: number;
      principalId: string;
      source: DefaultSessionSource;
    }>): Promise<IssuedSession> {
      const principalId = requireIdentifier(
        input.principalId,
        "Principal identifier",
      );
      const organizationId = optionalOrganizationId(input.organizationId);
      const permissionVersion = requirePermissionVersion(
        input.permissionVersion,
      );
      const source = requireSessionSource(input.source);
      const session = await runIdentityTransaction(options.dataSource, async (manager) => {
        return storeSession(manager, {
          expiresInSeconds: input.expiresInSeconds,
          ...(organizationId === undefined ? {} : { organizationId }),
          principalId, permissionVersion, source,
        }, await databaseTime(manager));
      });
      await audit({ action: "auth.session.issued", principalId, sessionId: session.sessionId });
      return session;
    },

    async issueInteractivePasswordSession(input: Readonly<{
      expiresInSeconds: number;
      organizationId?: string;
      password: string;
      permissionVersion: number;
      principalId: string;
      rateLimitKey: string;
      verificationCode?: string;
    }>) {
      const principalId = requireIdentifier(input.principalId, "Principal identifier");
      const organizationId = optionalOrganizationId(input.organizationId);
      const permissionVersion = requirePermissionVersion(input.permissionVersion);
      requireRateLimitKey(input.rateLimitKey);
      const where = { principalId, kind: "PASSWORD" as const, status: "ACTIVE" as const, revokedAt: IsNull() };
      const credential = await readIdentityPrimary((manager) => (
        manager.getRepository<PrincipalCredentialRow>(principalCredentialEntityName).findOneBy(where)
      ));
      if (credential?.secretHash == null
        || !await verifyEncodedPassword(credential.secretHash, input.password)) return undefined;

      const result = await runIdentityTransaction(options.dataSource, async (manager) => {
        if (!await lockPrincipal(manager, principalId)) return undefined;
        const credentials = manager.getRepository<PrincipalCredentialRow>(principalCredentialEntityName);
        const password = await credentials.findOne({ where, ...identityLock });
        if (password?.secretHash !== credential?.secretHash) return undefined;
        const factor = await credentials.findOne({
          where: { principalId, kind: "TOTP", status: "ACTIVE", revokedAt: IsNull() },
          ...identityLock,
        });
        const now = await databaseTime(manager);
        const code = input.verificationCode;
        let recoveryUsed = false;
        if (factor !== null) {
          if (code === undefined) return undefined;
          const recoveryCode = validateRecoveryCode(code);
          if (recoveryCode === undefined) {
            if (!await acceptTotpCode(credentials, factor, code, now)) return undefined;
          } else {
            recoveryUsed = await consumeRecoveryProof(
              manager, principalId, credentialDigest(protection, "recovery-code", recoveryCode), now,
            );
            if (!recoveryUsed) return undefined;
          }
        }
        const session = await storeSession(manager, {
          expiresInSeconds: input.expiresInSeconds,
          ...(organizationId === undefined ? {} : { organizationId }),
          principalId, permissionVersion, source: "PASSWORD",
        }, now);
        const generation = totpGeneration(factor);
        const factorProof = generation === null ? undefined : sealTotpEnvelope(
          totpSessionProofPurpose, session.sessionId, {
            generation, principalId,
            expiresAt: now.getTime() + recentInteractiveSessionSeconds * 1_000,
          },
        );
        return {
          recoveryUsed,
          session: Object.freeze({ ...session, ...(factorProof === undefined ? {} : { factorProof }) }),
        };
      });
      if (result === undefined) return undefined;
      if (result.recoveryUsed) await audit({ action: "auth.recovery.used", principalId });
      await audit({ action: "auth.session.issued", principalId, sessionId: result.session.sessionId });
      return result.session;
    },

    async issueInteractiveRecoverySession(input: Readonly<{
      code: string;
      organizationId?: string;
      permissionVersion: number;
      principalId: string;
      rateLimitKey: string;
    }>) {
      const principalId = requireIdentifier(input.principalId, "Principal identifier");
      const organizationId = optionalOrganizationId(input.organizationId);
      const permissionVersion = requirePermissionVersion(input.permissionVersion);
      requireRateLimitKey(input.rateLimitKey);
      const code = validateRecoveryCode(input.code);
      if (code === undefined) return undefined;
      const session = await runIdentityTransaction(options.dataSource, async (manager) => {
        if (!await lockPrincipal(manager, principalId)) return undefined;
        const now = await databaseTime(manager);
        if (!await consumeRecoveryProof(
          manager, principalId, credentialDigest(protection, "recovery-code", code), now,
        )) return undefined;
        return storeSession(manager, {
          expiresInSeconds: recentInteractiveSessionSeconds,
          ...(organizationId === undefined ? {} : { organizationId }),
          principalId, permissionVersion, source: "RECOVERY",
        }, now);
      });
      if (session === undefined) return undefined;
      await audit({ action: "auth.recovery.used", principalId });
      await audit({ action: "auth.session.issued", principalId, sessionId: session.sessionId });
      return session;
    },

    async resolveSession(input: Readonly<{
      currentPermissionVersion?: number;
      organizationId?: string;
      requireRecentInteractiveAuthentication?: boolean;
      token: string;
    }>): Promise<ResolvedDefaultSession | undefined> {
      if (
        typeof input.token !== "string"
        || input.token.length < 32
        || input.token.length > 255
      ) {
        return undefined;
      }
      const currentPermissionVersion = input.currentPermissionVersion === undefined
        ? undefined
        : requirePermissionVersion(input.currentPermissionVersion);
      const organizationId = optionalOrganizationId(input.organizationId);
      const requireRecent = input.requireRecentInteractiveAuthentication === true;
      const where = {
        sessionKey: credentialDigest(protection, "session", input.token),
        revokedAt: IsNull(),
        ...(currentPermissionVersion === undefined
          ? {}
          : { permissionVersion: currentPermissionVersion }),
        ...(organizationId === undefined ? {} : { organizationId }),
      };
      // Read the SQLite database clock and row together without starting
      // overlapping transactions on its single physical connection.
      const row = options.dataSource.options.type === "better-sqlite3"
        ? await options.dataSource.getRepository<AuthSessionRow>(authSessionEntityName)
          .createQueryBuilder("session")
          .where(where)
          .andWhere("julianday(session.expiresAt) > julianday('now')")
          .andWhere(
            "(:requireRecent = 0 OR julianday(session.createdAt) > julianday('now', :recentWindow))",
            { requireRecent: Number(requireRecent), recentWindow: `-${recentInteractiveSessionSeconds} seconds` },
          )
          .getOne()
        : await runIdentityTransaction(options.dataSource, async (manager) => {
          const now = await databaseTime(manager);
          const session = await manager.getRepository<AuthSessionRow>(
            authSessionEntityName,
          ).findOne({ where });
          return session !== null && new Date(session.expiresAt).getTime() > now.getTime()
            && (!requireRecent || now.getTime() - new Date(session.createdAt).getTime()
              < recentInteractiveSessionSeconds * 1_000)
            ? session
            : null;
        });
      if (row === null) return undefined;
      return Object.freeze({
        expiresAt: new Date(row.expiresAt).toISOString(),
        ...(row.organizationId === null
          ? {}
          : { organizationId: row.organizationId }),
        permissionVersion: row.permissionVersion,
        principalId: row.principalId,
        sessionId: row.sessionId,
        source: row.source,
      });
    },

    async resolveRecentSession(input: Readonly<{
      token: string;
    }>): Promise<ResolvedDefaultSession | undefined> {
      return service.resolveSession({ ...input, requireRecentInteractiveAuthentication: true });
    },

    async revokeSession(input: Readonly<{ sessionId: string }>) {
      const sessionId = requireIdentifier(input.sessionId, "Session identifier");
      const result = await runIdentityTransaction(options.dataSource, async (manager) => {
        const now = await databaseTime(manager);
        const repository = manager.getRepository<AuthSessionRow>(
          authSessionEntityName,
        );
        const row = await repository.findOne({ where: { sessionId } });
        if (row === null || row.revokedAt !== null) {
          return undefined;
        }
        await repository.update({ sessionId }, { revokedAt: now });
        return row.principalId;
      });
      if (result !== undefined) {
        await audit({
          action: "auth.session.revoked",
          principalId: result,
          sessionId,
        });
      }
    },

    async listSessions() {
      const rows = await options.dataSource.getRepository<AuthSessionRow>(
        authSessionEntityName,
      ).find({ order: { createdAt: "DESC", sessionId: "ASC" } });
      return Object.freeze(rows.map((row) => Object.freeze({
        createdAt: new Date(row.createdAt).toISOString(),
        expiresAt: new Date(row.expiresAt).toISOString(),
        organizationId: row.organizationId,
        permissionVersion: row.permissionVersion,
        principalId: row.principalId,
        revokedAt: row.revokedAt === null
          ? null
          : new Date(row.revokedAt).toISOString(),
        sessionId: row.sessionId,
        source: row.source,
      })));
    },

    async beginInteractiveTotp(input: Readonly<{
      accountProof?: string;
      factorProof?: string;
      issuer: string;
      principalId: string;
      sessionId: string;
    }>) {
      const principalId = requireIdentifier(input.principalId, "Principal identifier");
      const current = await readIdentityPrimary((manager) => (
        manager.getRepository<PrincipalCredentialRow>(principalCredentialEntityName)
          .findOneBy({ principalId, kind: "TOTP" })
      ));
      const generation = totpGeneration(current);
      const now = await readIdentityPrimary(async (manager) => {
        const sampledAt = await databaseTime(manager);
        const recent = await manager.getRepository<AuthSessionRow>(authSessionEntityName)
          .existsBy(recentPasswordSession({ principalId, sessionId: input.sessionId }, sampledAt));
        return recent ? sampledAt : undefined;
      });
      if (now === undefined) return undefined;
      const proof = input.factorProof === undefined ? undefined
        : openTotpEnvelope<TotpFactorProof>(totpSessionProofPurpose, input.sessionId, input.factorProof);
      const sessionProvesFactor = proof !== undefined
        && proof.principalId === principalId
        && proof.generation === generation
        && proof.expiresAt > now.getTime();
      let recoveryHash: string | undefined;
      if (current?.status === "ACTIVE" && !sessionProvesFactor) {
        if (input.accountProof === undefined) return undefined;
        const recoveryCode = validateRecoveryCode(input.accountProof);
        if (recoveryCode !== undefined) {
          recoveryHash = credentialDigest(protection, "recovery-code", recoveryCode);
          const available = await readIdentityPrimary((manager) => (
            manager.getRepository<RecoveryCodeRow>(recoveryCodeEntityName).existsBy({
            principalId,
            codeHash: recoveryHash,
            usedAt: IsNull(),
            revokedAt: IsNull(),
            })
          ));
          if (!available) return undefined;
        } else if (!await service.verifyTotp({
          activeOnly: true,
          code: input.accountProof,
          ...(generation === null ? {} : { expectedGeneration: generation }),
          principalId,
        })) return undefined;
      }

      const secretBytes = createTotpSecret();
      try {
        const secret = encodeBase32(secretBytes);
        const challenge = sealTotpEnvelope(totpEnrollmentPurpose, input.sessionId, {
          expiresAt: now.getTime() + recentInteractiveSessionSeconds * 1_000,
          generation,
          principalId,
          ...(recoveryHash === undefined ? {} : { recoveryHash }),
          secret: secretBytes.toString("base64url"),
        } satisfies TotpEnrollmentChallenge);
        return Object.freeze({
          challenge,
          secret,
          uri: createTotpUri({ accountLabel: principalId, issuer: input.issuer, secret }),
        });
      } finally {
        secretBytes.fill(0);
      }
    },

    async confirmInteractiveTotp(input: Readonly<{
      challenge: string;
      code: string;
      principalId: string;
      sessionId: string;
    }>) {
      const principalId = requireIdentifier(input.principalId, "Principal identifier");
      const challenge = openTotpEnvelope<TotpEnrollmentChallenge>(
        totpEnrollmentPurpose, input.sessionId, input.challenge,
      );
      if (challenge === undefined || challenge.principalId !== principalId) return undefined;
      const secret = Buffer.from(challenge.secret, "base64url");
      const codes = Array.from({ length: 10 }, createRecoveryCode);
      let result: { credentialId: string; replaced: boolean } | undefined;
      try {
        result = await runIdentityTransaction(options.dataSource, async (manager) => {
          if (!await lockPrincipal(manager, principalId)) return undefined;
          const now = await databaseTime(manager);
          if (challenge.expiresAt <= now.getTime()) return undefined;
          const counter = verifyTotpCode(secret, input.code, totpCounter(now));
          if (counter === undefined) return undefined;
          const sessions = manager.getRepository<AuthSessionRow>(authSessionEntityName);
          const recent = await sessions.findOne({
            where: recentPasswordSession({ principalId, sessionId: input.sessionId }, now),
            ...identityLock,
          });
          if (recent === null) return undefined;
          const repository = manager.getRepository<PrincipalCredentialRow>(principalCredentialEntityName);
          const current = await repository.findOneBy({ principalId, kind: "TOTP" });
          if (totpGeneration(current) !== challenge.generation) return undefined;
          const credentialId = current?.credentialId ?? randomUUID();
          const next = {
            protectedSecret: protectCredential(protection, "totp", credentialId, secret),
            protectionKeyId: protection.protectionKeyId,
            status: "ACTIVE" as const,
            lastUsedCounter: counter,
            updatedAt: now,
            revokedAt: null,
          };
          if (current === null) {
            await repository.insert({
              ...next, credentialId, principalId, kind: "TOTP", secretHash: null, createdAt: now,
            });
          } else {
            const swapped = await repository.update({
              credentialId,
              status: current.status,
              protectedSecret: current.protectedSecret ?? IsNull(),
            }, next);
            if (swapped.affected !== 1) return undefined;
          }
          if (challenge.recoveryHash !== undefined) {
            const consumed = await consumeRecoveryProof(manager, principalId, challenge.recoveryHash, now);
            if (!consumed) throw new TypeError("Authenticator proof is unavailable.");
          }
          await storeRecoveryCodes(manager, principalId, codes, now);
          return { credentialId, replaced: current?.status === "ACTIVE" };
        });
      } finally {
        secret.fill(0);
      }
      if (result === undefined) return undefined;
      await audit({
        action: result.replaced ? "auth.totp.replaced" : "auth.totp.enrolled",
        credentialId: result.credentialId,
        principalId,
      });
      if (challenge.recoveryHash !== undefined) {
        await audit({ action: "auth.recovery.used", principalId });
      }
      await audit({ action: "auth.recovery.issued", principalId });
      return Object.freeze(codes);
    },

    async enrollTotp(input: Readonly<{
      accountLabel: string;
      issuer: string;
      principalId: string;
      requireInactive?: boolean;
    }>) {
      const principalId = requireIdentifier(
        input.principalId,
        "Principal identifier",
      );
      const secretBytes = createTotpSecret();
      const secret = encodeBase32(secretBytes);
      const credentialId = await runIdentityTransaction(options.dataSource, async (manager) => {
        if (!await lockPrincipal(manager, principalId)) throw new TypeError("Principal is unavailable.");
        const repository = manager.getRepository<PrincipalCredentialRow>(
          principalCredentialEntityName,
        );
        const existing = await repository.findOne({
          where: { principalId, kind: "TOTP" },
        });
        if (input.requireInactive === true && existing?.status === "ACTIVE") {
          throw new TypeError("An active authenticator is already enrolled.");
        }
        const credentialId = existing?.credentialId ?? randomUUID();
        const now = await databaseTime(manager);
        const protectedSecret = protectCredential(
          protection,
          "totp",
          credentialId,
          secretBytes,
        );
        if (existing === null) {
          await repository.insert({
            credentialId,
            principalId,
            kind: "TOTP",
            secretHash: null,
            protectedSecret,
            protectionKeyId: protection.protectionKeyId,
            status: "PENDING",
            lastUsedCounter: null,
            createdAt: now,
            updatedAt: now,
            revokedAt: null,
          });
        } else {
          const updated = await repository.update(
            { credentialId, ...(input.requireInactive === true ? { status: existing.status } : {}) },
            {
              protectedSecret,
              protectionKeyId: protection.protectionKeyId,
              status: "PENDING",
              lastUsedCounter: null,
              updatedAt: now,
              revokedAt: null,
            },
          );
          if (updated.affected !== 1) throw new TypeError("Authenticator enrollment changed.");
        }
        return credentialId;
      });
      secretBytes.fill(0);
      await audit({
        action: "auth.totp.enrolled",
        credentialId,
        principalId,
      });
      return Object.freeze({
        secret,
        uri: createTotpUri({
          accountLabel: input.accountLabel,
          issuer: input.issuer,
          secret,
        }),
      });
    },

    async hasActiveTotp(input: Readonly<{ principalId: string }>) {
      return readIdentityPrimary((manager) => (
        manager.getRepository<PrincipalCredentialRow>(principalCredentialEntityName).existsBy({
          principalId: input.principalId, kind: "TOTP", status: "ACTIVE", revokedAt: IsNull(),
        })
      ));
    },

    async verifyTotp(input: Readonly<{
      activeOnly?: boolean;
      code: string;
      expectedGeneration?: string;
      principalId: string;
    }>) {
      const principalId = requireIdentifier(input.principalId, "Principal identifier");
      return runIdentityTransaction(options.dataSource, async (manager) => {
        if (!await lockPrincipal(manager, principalId)) return false;
        const repository = manager.getRepository<PrincipalCredentialRow>(principalCredentialEntityName);
        const row = await repository.findOne({
          where: {
            principalId,
            kind: "TOTP",
            revokedAt: IsNull(),
            ...(input.activeOnly === true ? { status: "ACTIVE" } : {}),
          },
          ...identityLock,
        });
        if (row === null
          || (input.expectedGeneration !== undefined && totpGeneration(row) !== input.expectedGeneration)) {
          return false;
        }
        return acceptTotpCode(repository, row, input.code, await databaseTime(manager));
      });
    },

    async issueRecoveryCodes(input: Readonly<{
      count?: number;
      principalId: string;
    }>) {
      const principalId = requireIdentifier(
        input.principalId,
        "Principal identifier",
      );
      const count = input.count ?? 10;
      if (!Number.isSafeInteger(count) || count < 1 || count > 20) {
        throw new TypeError("Recovery code count is invalid.");
      }
      const codes = Array.from({ length: count }, createRecoveryCode);
      await runIdentityTransaction(options.dataSource, async (manager) => {
        const now = await databaseTime(manager);
        await storeRecoveryCodes(manager, principalId, codes, now);
      });
      await audit({ action: "auth.recovery.issued", principalId });
      return Object.freeze(codes);
    },

    async consumeRecoveryCode(input: Readonly<{
      code: string;
      principalId: string;
      rateLimitKey: string;
    }>) {
      const principalId = requireIdentifier(
        input.principalId,
        "Principal identifier",
      );
      requireRateLimitKey(input.rateLimitKey);
      const code = validateRecoveryCode(input.code);
      if (code === undefined) {
        return false;
      }
      const used = await runIdentityTransaction(options.dataSource, async (manager) => (
        consumeRecoveryProof(
          manager, principalId, credentialDigest(protection, "recovery-code", code),
          await databaseTime(manager),
        )
      ));
      if (used) {
        await audit({ action: "auth.recovery.used", principalId });
      }
      return used;
    },

    async resetMultiFactor(input: Readonly<{ principalId: string }>) {
      const principalId = requireIdentifier(
        input.principalId,
        "Principal identifier",
      );
      await runIdentityTransaction(options.dataSource, async (manager) => {
        if (!await lockPrincipal(manager, principalId)) return;
        const now = await databaseTime(manager);
        await manager.getRepository<PrincipalCredentialRow>(
          principalCredentialEntityName,
        ).update(
          {
            principalId,
            kind: "TOTP",
            revokedAt: IsNull(),
          },
          { status: "REVOKED", revokedAt: now, updatedAt: now },
        );
        await manager.getRepository<RecoveryCodeRow>(recoveryCodeEntityName)
          .update(
            { principalId, usedAt: IsNull(), revokedAt: IsNull() },
            { revokedAt: now },
          );
      });
      await audit({ action: "auth.mfa.reset", principalId });
    },

    async readMultiFactor(input: Readonly<{ principalId: string }>) {
      const principalId = requireIdentifier(
        input.principalId,
        "Principal identifier",
      );
      const [credential, recoveryCodes] = await Promise.all([
        options.dataSource.getRepository<PrincipalCredentialRow>(
          principalCredentialEntityName,
        ).findOne({
          where: {
            principalId,
            kind: "TOTP",
            status: "ACTIVE",
            revokedAt: IsNull(),
          },
        }),
        options.dataSource.getRepository<RecoveryCodeRow>(
          recoveryCodeEntityName,
        ).count({
          where: {
            principalId,
            usedAt: IsNull(),
            revokedAt: IsNull(),
          },
        }),
      ]);
      return Object.freeze({
        principalId,
        recoveryCodesRemaining: recoveryCodes,
        totpEnabled: credential !== null,
      });
    },
  };

  return Object.freeze(service);
}

export type DefaultIdentityService = ReturnType<
  typeof createDefaultIdentityService
>;
