import {
  generateKeyPairSync,
  randomUUID,
} from "node:crypto";

import type { JWK, JWKS } from "oidc-provider";
import { IsNull, type DataSource, type EntityManager } from "typeorm";
import type { PublicCursorQuery } from "@reserbase/core";

import {
  createCredentialProtectionContext,
  protectCredential,
  unprotectCredential,
} from "../credentials/credential-protection.js";
import {
  boundedManagementQuery,
  managementPage,
} from "./management-page.js";

const oauthSigningKeyEntityName = "ReserbaseOAuthSigningKey";

type OAuthSigningKeyRow = {
  keyId: string;
  publicJwk: string;
  protectedPrivateJwk: string;
  protectionKeyId: string;
  createdAt: Date;
  activatedAt: Date;
  retireAfter: Date | null;
  revokedAt: Date | null;
};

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

function parseJwk(value: string) {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new TypeError();
    }
    return parsed as JWK;
  } catch (error) {
    throw new TypeError("Stored OAuth signing key is invalid.", { cause: error });
  }
}

function publicJwk(jwk: JWK): JWK {
  const {
    d: _d,
    p: _p,
    q: _q,
    dp: _dp,
    dq: _dq,
    qi: _qi,
    k: _k,
    ...publicFields
  } = jwk;
  return publicFields;
}

export function createOAuthSigningKeyService(options: Readonly<{
  credentialProtectionKey: Uint8Array;
  dataSource: DataSource;
}>) {
  const protection = createCredentialProtectionContext(
    options.credentialProtectionKey,
  );

  async function activeRows() {
    const now = await databaseTime(options.dataSource.manager);
    const rows = await options.dataSource.getRepository<OAuthSigningKeyRow>(
      oauthSigningKeyEntityName,
    ).find({
      where: { revokedAt: IsNull() },
      order: { activatedAt: "DESC", keyId: "ASC" },
    });
    return rows.filter((row) => (
      row.retireAfter === null
      || new Date(row.retireAfter).getTime() > now.getTime()
    )).sort((left, right) => {
      if (left.retireAfter === null && right.retireAfter !== null) return -1;
      if (left.retireAfter !== null && right.retireAfter === null) return 1;
      return new Date(right.activatedAt).getTime()
        - new Date(left.activatedAt).getTime();
    });
  }

  return Object.freeze({
    async list(query: PublicCursorQuery) {
      const bounded = boundedManagementQuery(query);
      const builder = options.dataSource.getRepository<OAuthSigningKeyRow>(
        oauthSigningKeyEntityName,
      ).createQueryBuilder("signingKey")
        .orderBy("signingKey.keyId", "ASC")
        .take(bounded.limit + 1);
      if (bounded.cursorIdentifier !== null) {
        builder.andWhere("signingKey.keyId > :cursorIdentifier", {
          cursorIdentifier: bounded.cursorIdentifier,
        });
      }
      const rows = await builder.getMany();
      return managementPage(rows.map((row) => Object.freeze({
        keyId: row.keyId,
        publicJwk: publicJwk(parseJwk(row.publicJwk)),
        createdAt: new Date(row.createdAt).toISOString(),
        activatedAt: new Date(row.activatedAt).toISOString(),
        retireAfter: row.retireAfter === null
          ? null
          : new Date(row.retireAfter).toISOString(),
        revokedAt: row.revokedAt === null
          ? null
          : new Date(row.revokedAt).toISOString(),
      })), bounded.limit, (row) => row.keyId);
    },

    async rotate(input: Readonly<{ overlapSeconds: number }>) {
      if (
        !Number.isSafeInteger(input.overlapSeconds)
        || input.overlapSeconds < 60
        || input.overlapSeconds > 86_400
      ) {
        throw new TypeError("Signing-key overlap is invalid.");
      }
      const keyId = randomUUID();
      const { privateKey } = generateKeyPairSync("ec", {
        namedCurve: "P-256",
      });
      const privateJwk = {
        ...privateKey.export({ format: "jwk" }),
        alg: "ES256",
        kid: keyId,
        use: "sig",
      } satisfies JWK;
      const publicValue = publicJwk(privateJwk);
      await options.dataSource.transaction(async (manager) => {
        const now = await databaseTime(manager);
        const retireAfter = new Date(
          now.getTime() + (input.overlapSeconds * 1_000),
        );
        const repository = manager.getRepository<OAuthSigningKeyRow>(
          oauthSigningKeyEntityName,
        );
        await repository.update(
          { retireAfter: IsNull(), revokedAt: IsNull() },
          { retireAfter },
        );
        await repository.insert({
          keyId,
          publicJwk: JSON.stringify(publicValue),
          protectedPrivateJwk: protectCredential(
            protection,
            "oauth-signing-key",
            keyId,
            Buffer.from(JSON.stringify(privateJwk), "utf8"),
          ),
          protectionKeyId: protection.protectionKeyId,
          createdAt: now,
          activatedAt: now,
          retireAfter: null,
          revokedAt: null,
        });
      });
      return Object.freeze({ keyId });
    },

    async loadProviderJwks(): Promise<JWKS> {
      const rows = await activeRows();
      return Object.freeze({
        keys: rows.map((row) => {
          const plaintext = unprotectCredential(
            protection,
            "oauth-signing-key",
            row.keyId,
            row.protectionKeyId,
            row.protectedPrivateJwk,
          );
          const jwk = parseJwk(plaintext.toString("utf8"));
          plaintext.fill(0);
          return jwk;
        }),
      });
    },

    async loadPublicJwks(): Promise<JWKS> {
      const rows = await activeRows();
      return Object.freeze({
        keys: rows.map((row) => publicJwk(parseJwk(row.publicJwk))),
      });
    },

    async revoke(keyId: string) {
      return options.dataSource.transaction(async (manager) => {
        const now = await databaseTime(manager);
        const result = await manager.getRepository<OAuthSigningKeyRow>(
          oauthSigningKeyEntityName,
        ).update(
          { keyId, revokedAt: IsNull() },
          { revokedAt: now, retireAfter: now },
        );
        return result.affected === 1;
      });
    },
  });
}

export type OAuthSigningKeyService = ReturnType<
  typeof createOAuthSigningKeyService
>;
