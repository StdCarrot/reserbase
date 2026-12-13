import { IsNull, MoreThan, Or, type DataSource, type EntityManager } from "typeorm";

import {
  apiCredentialEntityName,
  type ApiCredentialRecord,
} from "../entities/api-credential.js";
import {
  applicationPasswordEntityName,
  type ApplicationPasswordRecord,
} from "../entities/application-password.js";
import { readDatabaseTime } from "./database-time.js";
import { repositoryTransactionAccess, requireActiveTransactionManager } from "./transaction.js";

function identifier(value: string, name: string) {
  if (
    typeof value !== "string"
    || value.length === 0
    || Array.from(value).length > 64
  ) {
    throw new TypeError(`${name} is invalid.`);
  }
  return value;
}

export function createTypeOrmExchangeCredentialRepository(
  dataSource: DataSource,
  suppliedManager?: EntityManager,
) {
  if (!dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }
  const access = repositoryTransactionAccess(dataSource, suppliedManager);
  const readManager = () => suppliedManager === undefined
    ? dataSource.manager
    : requireActiveTransactionManager(dataSource, suppliedManager);
  return Object.freeze({
    async now() {
      return readDatabaseTime(readManager());
    },

    async insertApiCredential(record: ApiCredentialRecord) {
      await access.read((manager) => manager.getRepository<ApiCredentialRecord>(
        apiCredentialEntityName,
      ).insert(record));
    },

    async listApiCredentials(input: Readonly<{
      organizationId: string;
      principalId: string;
    }>) {
      return readManager().getRepository<ApiCredentialRecord>(
        apiCredentialEntityName,
      ).find({
        where: {
          organizationId: identifier(
            input.organizationId,
            "Organization identifier",
          ),
          principalId: identifier(input.principalId, "Principal identifier"),
        },
        order: { createdAt: "ASC", credentialId: "ASC" },
      });
    },

    async findApiCredential(input: Readonly<{
      credentialId: string;
      organizationId: string;
    }>) {
      return readManager().getRepository<ApiCredentialRecord>(
        apiCredentialEntityName,
      ).findOneBy({
        credentialId: identifier(input.credentialId, "Credential identifier"),
        organizationId: identifier(
          input.organizationId,
          "Organization identifier",
        ),
      });
    },

    async touchApiCredential(input: Readonly<{
      credentialId: string;
      organizationId: string;
    }>) {
      return access.write(async (manager) => {
        const now = await readDatabaseTime(manager);
        const result = await manager.getRepository<ApiCredentialRecord>(
          apiCredentialEntityName,
        ).update({
          credentialId: identifier(
            input.credentialId,
            "Credential identifier",
          ),
          organizationId: identifier(
            input.organizationId,
            "Organization identifier",
          ),
          expiresAt: Or(IsNull(), MoreThan(now)),
          revokedAt: IsNull(),
        }, { lastUsedAt: now });
        return result.affected === 1 ? now : undefined;
      });
    },

    async revokeApiCredential(input: Readonly<{
      credentialId: string;
      organizationId: string;
      principalId: string;
    }>) {
      return access.write(async (manager) => {
        const now = await readDatabaseTime(manager);
        const result = await manager.getRepository<ApiCredentialRecord>(
          apiCredentialEntityName,
        ).update({
          credentialId: identifier(
            input.credentialId,
            "Credential identifier",
          ),
          organizationId: identifier(
            input.organizationId,
            "Organization identifier",
          ),
          principalId: identifier(input.principalId, "Principal identifier"),
          revokedAt: IsNull(),
        }, { revokedAt: now });
        return result.affected === 1;
      });
    },

    async insertApplicationPassword(record: ApplicationPasswordRecord) {
      await access.read((manager) => manager.getRepository<ApplicationPasswordRecord>(
        applicationPasswordEntityName,
      ).insert(record));
    },

    async listApplicationPasswords(input: Readonly<{
      organizationId: string;
      principalId: string;
    }>) {
      return readManager().getRepository<ApplicationPasswordRecord>(
        applicationPasswordEntityName,
      ).find({
        where: {
          organizationId: identifier(
            input.organizationId,
            "Organization identifier",
          ),
          principalId: identifier(input.principalId, "Principal identifier"),
        },
        order: { createdAt: "ASC", applicationPasswordId: "ASC" },
      });
    },

    async findApplicationPassword(input: Readonly<{
      applicationPasswordId: string;
      organizationId: string;
      principalId: string;
    }>) {
      return readManager().getRepository<ApplicationPasswordRecord>(
        applicationPasswordEntityName,
      ).findOneBy({
        applicationPasswordId: identifier(
          input.applicationPasswordId,
          "Application-password identifier",
        ),
        organizationId: identifier(
          input.organizationId,
          "Organization identifier",
        ),
        principalId: identifier(input.principalId, "Principal identifier"),
      });
    },

    async touchApplicationPassword(input: Readonly<{
      applicationPasswordId: string;
      organizationId: string;
      principalId: string;
    }>) {
      return access.write(async (manager) => {
        const now = await readDatabaseTime(manager);
        const result = await manager.getRepository<ApplicationPasswordRecord>(
          applicationPasswordEntityName,
        ).update({
          applicationPasswordId: identifier(
            input.applicationPasswordId,
            "Application-password identifier",
          ),
          organizationId: identifier(
            input.organizationId,
            "Organization identifier",
          ),
          principalId: identifier(
            input.principalId,
            "Principal identifier",
          ),
          expiresAt: Or(IsNull(), MoreThan(now)),
          revokedAt: IsNull(),
        }, { lastUsedAt: now });
        return result.affected === 1 ? now : undefined;
      });
    },

    async revokeApplicationPassword(input: Readonly<{
      applicationPasswordId: string;
      organizationId: string;
      principalId: string;
    }>) {
      return access.write(async (manager) => {
        const now = await readDatabaseTime(manager);
        const result = await manager.getRepository<ApplicationPasswordRecord>(
          applicationPasswordEntityName,
        ).update({
          applicationPasswordId: identifier(
            input.applicationPasswordId,
            "Application-password identifier",
          ),
          organizationId: identifier(
            input.organizationId,
            "Organization identifier",
          ),
          principalId: identifier(
            input.principalId,
            "Principal identifier",
          ),
          revokedAt: IsNull(),
        }, { revokedAt: now });
        return result.affected === 1;
      });
    },
  });
}

export type TypeOrmExchangeCredentialRepository = ReturnType<
  typeof createTypeOrmExchangeCredentialRepository
>;
