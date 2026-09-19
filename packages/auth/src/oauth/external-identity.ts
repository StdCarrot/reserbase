import {
  randomBytes,
  randomUUID,
} from "node:crypto";

import { IsNull, type DataSource, type EntityManager } from "typeorm";

import {
  createCredentialProtectionContext,
  credentialDigest,
} from "../credentials/credential-protection.js";

const externalIdentityEntityName = "ReserbaseExternalIdentity";
const externalIdentityTransactionEntityName =
  "ReserbaseExternalIdentityTransaction";

type ExternalIdentityRow = {
  externalIdentityId: string;
  issuer: string;
  subjectKey: string;
  principalId: string;
  createdAt: Date;
  revokedAt: Date | null;
};

type ExternalIdentityTransactionRow = {
  transactionId: string;
  stateKey: string;
  nonceKey: string;
  providerId: string;
  redirectUri: string;
  createdAt: Date;
  expiresAt: Date;
  consumedAt: Date | null;
};

export type VerifiedExternalIdentity = Readonly<{
  issuer: string;
  nonce: string;
  subject: string;
}>;

async function databaseTime(manager: EntityManager) {
  const query = manager.connection.options.type === "mysql"
    ? "SELECT ROUND(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000) AS value"
    : manager.connection.options.type === "postgres"
      ? `SELECT CURRENT_TIMESTAMP AS "value"`
      : "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS value";
  const rows = await manager.query(query) as Array<{ value: unknown }>;
  if (manager.connection.options.type === "mysql") {
    const value = Number(rows[0]?.value);
    if (!Number.isSafeInteger(value)) throw new TypeError("Database time is invalid.");
    return new Date(value);
  }
  const value = rows[0]?.value;
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) throw new TypeError("Database time is invalid.");
  return date;
}

function requireIdentifier(value: unknown, label: string) {
  if (
    typeof value !== "string"
    || value.trim().length === 0
    || Array.from(value).length > 64
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

function requireUrl(value: unknown, label: string) {
  if (typeof value !== "string" || value.length > 2_048) {
    throw new TypeError(`${label} is invalid.`);
  }
  try {
    const url = new URL(value);
    if (
      (
        url.href !== value
        && !(url.pathname === "/" && url.href === `${value}/`)
      )
      || url.hash !== ""
      || (
        url.protocol !== "https:"
        && !(
          url.protocol === "http:"
          && (url.hostname === "localhost" || url.hostname === "127.0.0.1")
        )
      )
    ) {
      throw new TypeError();
    }
    return value;
  } catch {
    throw new TypeError(`${label} is invalid.`);
  }
}

export function createExternalIdentityService(options: Readonly<{
  credentialProtectionKey: Uint8Array;
  dataSource: DataSource;
}>) {
  const protection = createCredentialProtectionContext(
    options.credentialProtectionKey,
  );

  return Object.freeze({
    async list() {
      const rows = await options.dataSource.getRepository<ExternalIdentityRow>(
        externalIdentityEntityName,
      ).find({ order: { createdAt: "DESC", externalIdentityId: "ASC" } });
      return Object.freeze(rows.map((row) => Object.freeze({
        externalIdentityId: row.externalIdentityId,
        issuer: row.issuer,
        principalId: row.principalId,
        createdAt: new Date(row.createdAt).toISOString(),
        revokedAt: row.revokedAt === null
          ? null
          : new Date(row.revokedAt).toISOString(),
      })));
    },

    async begin(input: Readonly<{
      providerId: string;
      redirectUri: string;
    }>) {
      const providerId = requireIdentifier(input.providerId, "Provider identifier");
      const redirectUri = requireUrl(input.redirectUri, "External redirect URI");
      const state = randomBytes(32).toString("base64url");
      const nonce = randomBytes(32).toString("base64url");
      await options.dataSource.transaction(async (manager) => {
        const createdAt = await databaseTime(manager);
        await manager.getRepository<ExternalIdentityTransactionRow>(
          externalIdentityTransactionEntityName,
        ).insert({
          transactionId: randomUUID(),
          stateKey: credentialDigest(protection, "external-state", state),
          nonceKey: credentialDigest(protection, "external-nonce", nonce),
          providerId,
          redirectUri,
          createdAt,
          expiresAt: new Date(createdAt.getTime() + (10 * 60 * 1_000)),
          consumedAt: null,
        });
      });
      return Object.freeze({ nonce, state });
    },

    async complete(input: Readonly<{
      linkAuthorized?: boolean;
      linkPrincipalId?: string;
      state: string;
      verifier: () => Promise<VerifiedExternalIdentity>;
    }>) {
      if (
        typeof input.state !== "string"
        || input.state.length < 32
        || input.state.length > 255
        || typeof input.verifier !== "function"
      ) {
        throw new TypeError("External identity transaction is invalid.");
      }
      const verified = await input.verifier();
      const issuer = requireUrl(verified.issuer, "External identity issuer");
      if (
        typeof verified.subject !== "string"
        || verified.subject.length === 0
        || Array.from(verified.subject).length > 255
        || typeof verified.nonce !== "string"
      ) {
        throw new TypeError("Verified external identity is invalid.");
      }
      const stateKey = credentialDigest(
        protection,
        "external-state",
        input.state,
      );
      const nonceKey = credentialDigest(
        protection,
        "external-nonce",
        verified.nonce,
      );
      const subjectKey = credentialDigest(
        protection,
        `external-subject:${issuer}`,
        verified.subject,
      );
      return options.dataSource.transaction(async (manager) => {
        const now = await databaseTime(manager);
        const transactions = manager.getRepository<ExternalIdentityTransactionRow>(
          externalIdentityTransactionEntityName,
        );
        const transaction = await transactions.findOne({
          where: { stateKey, consumedAt: IsNull() },
        });
        if (
          transaction === null
          || transaction.nonceKey !== nonceKey
          || new Date(transaction.expiresAt).getTime() <= now.getTime()
        ) {
          throw new TypeError("External identity transaction is invalid.");
        }
        const consumed = await transactions.update(
          { transactionId: transaction.transactionId, consumedAt: IsNull() },
          { consumedAt: now },
        );
        if (consumed.affected !== 1) {
          throw new TypeError("External identity transaction is invalid.");
        }

        const identities = manager.getRepository<ExternalIdentityRow>(
          externalIdentityEntityName,
        );
        const existing = await identities.findOne({
          where: { issuer, subjectKey, revokedAt: IsNull() },
        });
        if (existing !== null) {
          return Object.freeze({ principalId: existing.principalId });
        }
        if (input.linkPrincipalId === undefined) {
          throw new TypeError("External identity is not linked.");
        }
        if (input.linkAuthorized !== true) {
          throw new TypeError("Account linking is not authorized.");
        }
        const principalId = requireIdentifier(
          input.linkPrincipalId,
          "Principal identifier",
        );
        await identities.insert({
          externalIdentityId: randomUUID(),
          issuer,
          subjectKey,
          principalId,
          createdAt: now,
          revokedAt: null,
        });
        return Object.freeze({ principalId });
      });
    },

    async revoke(externalIdentityId: string) {
      const validatedId = requireIdentifier(
        externalIdentityId,
        "External identity identifier",
      );
      await options.dataSource.transaction(async (manager) => {
        const now = await databaseTime(manager);
        await manager.getRepository<ExternalIdentityRow>(
          externalIdentityEntityName,
        ).update(
          { externalIdentityId: validatedId, revokedAt: IsNull() },
          { revokedAt: now },
        );
      });
    },
  });
}

export type ExternalIdentityService = ReturnType<
  typeof createExternalIdentityService
>;
