import { IsNull, type DataSource } from "typeorm";

import {
  authSessionEntityName,
  type AuthSessionRecord,
} from "../entities/auth-session.js";
import {
  principalCredentialEntityName,
  type PrincipalCredentialRecord,
} from "../entities/principal-credential.js";
import {
  recoveryCodeEntityName,
  type RecoveryCodeRecord,
} from "../entities/recovery-code.js";
import { readDatabaseTime } from "./database-time.js";
import { runInTransaction } from "./transaction.js";

function requireIdentifier(value: unknown, name: string) {
  if (
    typeof value !== "string"
    || value.trim().length === 0
    || Array.from(value).length > 64
  ) {
    throw new TypeError(`${name} is invalid.`);
  }
  return value;
}

export function createTypeOrmAuthCredentialRepository(
  dataSource: DataSource,
) {
  if (!dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }

  return Object.freeze({
    async listPrincipalCredentials(principalId: string) {
      return dataSource.getRepository<PrincipalCredentialRecord>(
        principalCredentialEntityName,
      ).find({
        where: {
          principalId: requireIdentifier(
            principalId,
            "Principal identifier",
          ),
        },
        order: { kind: "ASC", credentialId: "ASC" },
      });
    },

    async listPrincipalSessions(principalId: string) {
      return dataSource.getRepository<AuthSessionRecord>(
        authSessionEntityName,
      ).find({
        where: {
          principalId: requireIdentifier(
            principalId,
            "Principal identifier",
          ),
        },
        order: { createdAt: "ASC", sessionId: "ASC" },
      });
    },

    async revokeSession(sessionId: string) {
      return runInTransaction(dataSource, async (manager) => {
        const now = await readDatabaseTime(manager);
        const result = await manager.getRepository<AuthSessionRecord>(
          authSessionEntityName,
        ).update(
          {
            sessionId: requireIdentifier(sessionId, "Session identifier"),
            revokedAt: IsNull(),
          },
          { revokedAt: now },
        );
        return result.affected === 1;
      });
    },

    async countActiveRecoveryCodes(principalId: string) {
      return dataSource.getRepository<RecoveryCodeRecord>(
        recoveryCodeEntityName,
      ).count({
        where: {
          principalId: requireIdentifier(
            principalId,
            "Principal identifier",
          ),
          revokedAt: IsNull(),
          usedAt: IsNull(),
        },
      });
    },
  });
}
