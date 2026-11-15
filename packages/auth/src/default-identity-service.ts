import {
  randomBytes,
  randomUUID,
} from "node:crypto";

import {
  IsNull,
  type DataSource,
  type EntityManager,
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

  async function setPassword(input: Readonly<{
    password: string;
    principalId: string;
  }>, action: "auth.password.changed" | "auth.password.reset" = "auth.password.changed") {
    const principalId = requireIdentifier(
      input.principalId,
      "Principal identifier",
    );
    const secretHash = await hashPassword(input.password);
    const credentialId = await options.dataSource.transaction(async (manager) => {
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
    }>) {
      const principalId = requireIdentifier(
        input.principalId,
        "Principal identifier",
      );
      const secretHash = await hashPassword(input.password);
      const credentialId = await options.dataSource.transaction(async (manager) => {
        const repository = manager.getRepository<PrincipalCredentialRow>(
          principalCredentialEntityName,
        );
        const now = await databaseTime(manager);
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
      if (
        !Number.isSafeInteger(input.expiresInSeconds)
        || input.expiresInSeconds < 1
        || input.expiresInSeconds > 2_592_000
      ) {
        throw new TypeError("Session expiry is invalid.");
      }
      const sessionId = randomUUID();
      const token = randomBytes(32).toString("base64url");
      const sessionKey = credentialDigest(protection, "session", token);
      const expiresAt = await options.dataSource.transaction(async (manager) => {
        const createdAt = await databaseTime(manager);
        const expiresAt = new Date(
          createdAt.getTime() + (input.expiresInSeconds * 1_000),
        );
        await manager.getRepository<AuthSessionRow>(authSessionEntityName)
          .insert({
            sessionId,
            sessionKey,
            principalId,
            organizationId: organizationId ?? null,
            source,
            permissionVersion,
            createdAt,
            expiresAt,
            revokedAt: null,
          });
        return expiresAt;
      });
      await audit({ action: "auth.session.issued", principalId, sessionId });
      return Object.freeze({
        expiresAt: expiresAt.toISOString(),
        sessionId,
        token,
      });
    },

    async resolveSession(input: Readonly<{
      currentPermissionVersion?: number;
      organizationId?: string;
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
          .getOne()
        : await options.dataSource.transaction(async (manager) => {
          const now = await databaseTime(manager);
          const session = await manager.getRepository<AuthSessionRow>(
            authSessionEntityName,
          ).findOne({ where });
          return session !== null && new Date(session.expiresAt).getTime() > now.getTime()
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

    async revokeSession(input: Readonly<{ sessionId: string }>) {
      const sessionId = requireIdentifier(input.sessionId, "Session identifier");
      const result = await options.dataSource.transaction(async (manager) => {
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

    async enrollTotp(input: Readonly<{
      accountLabel: string;
      issuer: string;
      principalId: string;
    }>) {
      const principalId = requireIdentifier(
        input.principalId,
        "Principal identifier",
      );
      const secretBytes = createTotpSecret();
      const secret = encodeBase32(secretBytes);
      const credentialId = await options.dataSource.transaction(async (manager) => {
        const repository = manager.getRepository<PrincipalCredentialRow>(
          principalCredentialEntityName,
        );
        const existing = await repository.findOne({
          where: { principalId, kind: "TOTP" },
        });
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
          await repository.update(
            { credentialId },
            {
              protectedSecret,
              protectionKeyId: protection.protectionKeyId,
              status: "PENDING",
              lastUsedCounter: null,
              updatedAt: now,
              revokedAt: null,
            },
          );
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

    async verifyTotp(input: Readonly<{
      code: string;
      principalId: string;
    }>) {
      const principalId = requireIdentifier(
        input.principalId,
        "Principal identifier",
      );
      return options.dataSource.transaction(async (manager) => {
        const repository = manager.getRepository<PrincipalCredentialRow>(
          principalCredentialEntityName,
        );
        const row = await repository.findOne({
          where: {
            principalId,
            kind: "TOTP",
            revokedAt: IsNull(),
          },
        });
        if (
          row === null
          || row.protectedSecret === null
          || row.protectionKeyId === null
        ) {
          return false;
        }
        const secret = unprotectCredential(
          protection,
          "totp",
          row.credentialId,
          row.protectionKeyId,
          row.protectedSecret,
        );
        const now = await databaseTime(manager);
        const matchedCounter = verifyTotpCode(
          secret,
          input.code,
          totpCounter(now),
        );
        secret.fill(0);
        if (
          matchedCounter === undefined
          || (
            row.lastUsedCounter !== null
            && matchedCounter <= row.lastUsedCounter
          )
        ) {
          return false;
        }
        const result = await repository.createQueryBuilder()
          .update()
          .set({
            lastUsedCounter: matchedCounter,
            status: "ACTIVE",
            updatedAt: now,
          })
          .where("credential_id = :credentialId", {
            credentialId: row.credentialId,
          })
          .andWhere(
            "(last_used_counter IS NULL OR last_used_counter < :counter)",
            { counter: matchedCounter },
          )
          .andWhere("revoked_at IS NULL")
          .execute();
        return result.affected === 1;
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
      await options.dataSource.transaction(async (manager) => {
        const repository = manager.getRepository<RecoveryCodeRow>(
          recoveryCodeEntityName,
        );
        const now = await databaseTime(manager);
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
      const used = await options.dataSource.transaction(async (manager) => {
        const now = await databaseTime(manager);
        const result = await manager.getRepository<RecoveryCodeRow>(
          recoveryCodeEntityName,
        ).createQueryBuilder()
          .update()
          .set({ usedAt: now })
          .where("principal_id = :principalId", { principalId })
          .andWhere("code_hash = :codeHash", {
            codeHash: credentialDigest(protection, "recovery-code", code),
          })
          .andWhere("used_at IS NULL")
          .andWhere("revoked_at IS NULL")
          .execute();
        return result.affected === 1;
      });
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
      await options.dataSource.transaction(async (manager) => {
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
