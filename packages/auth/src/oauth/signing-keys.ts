import {
  createHash,
  generateKeyPairSync,
  randomUUID,
} from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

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
const maximumProviderSigningKeys = 64;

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

function requirePrivateSigningJwk(value: JWK, keyId: string) {
  if (
    value.alg !== "ES256"
    || value.crv !== "P-256"
    || value.kty !== "EC"
    || value.use !== "sig"
    || value.kid !== keyId
    || typeof value.d !== "string"
    || value.d.length === 0
    || typeof value.x !== "string"
    || value.x.length === 0
    || typeof value.y !== "string"
    || value.y.length === 0
  ) {
    throw new TypeError("Stored OAuth signing key is invalid.");
  }
  return Object.freeze({ ...value });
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

function createSigningKeyMaterial() {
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
  return Object.freeze({
    keyId,
    privateJwk,
    publicValue: publicJwk(privateJwk),
  });
}

export function createOAuthSigningKeyService(options: Readonly<{
  credentialProtectionKey: Uint8Array;
  dataSource: DataSource;
}>) {
  const protection = createCredentialProtectionContext(
    options.credentialProtectionKey,
  );

  async function activeRows(manager = options.dataSource.manager) {
    const now = await databaseTime(manager);
    const rows = await manager.getRepository<OAuthSigningKeyRow>(
      oauthSigningKeyEntityName,
    ).find({
      where: { revokedAt: IsNull() },
      order: { activatedAt: "DESC", keyId: "ASC" },
      take: maximumProviderSigningKeys + 1,
    });
    const active = rows.filter((row) => (
      row.retireAfter === null
      || new Date(row.retireAfter).getTime() > now.getTime()
    )).sort((left, right) => {
      if (left.retireAfter === null && right.retireAfter !== null) return -1;
      if (left.retireAfter !== null && right.retireAfter === null) return 1;
      return new Date(right.activatedAt).getTime()
        - new Date(left.activatedAt).getTime();
    });
    if (active.length > maximumProviderSigningKeys) {
      throw new TypeError(
        "OAuth provider signing-key configuration exceeds its limit.",
      );
    }
    return active;
  }

  function providerJwk(row: OAuthSigningKeyRow) {
    const plaintext = unprotectCredential(
      protection,
      "oauth-signing-key",
      row.keyId,
      row.protectionKeyId,
      row.protectedPrivateJwk,
    );
    try {
      const privateValue = requirePrivateSigningJwk(
        parseJwk(plaintext.toString("utf8")),
        row.keyId,
      );
      const storedPublic = publicJwk(parseJwk(row.publicJwk));
      if (
        JSON.stringify(publicJwk(privateValue))
        !== JSON.stringify(storedPublic)
      ) {
        throw new TypeError("Stored OAuth signing key pair is invalid.");
      }
      return privateValue;
    } finally {
      plaintext.fill(0);
    }
  }

  async function loadProviderSnapshot(
    manager = options.dataSource.manager,
  ) {
    const rows = await activeRows(manager);
    const keys = Object.freeze(rows.map(providerJwk));
    const version = createHash("sha256")
      .update("reserbase/oauth-provider-signing-keys/v1\0", "utf8")
      .update(JSON.stringify(rows.map((row) => Object.freeze({
        activatedAt: new Date(row.activatedAt).toISOString(),
        keyId: row.keyId,
        publicJwk: row.publicJwk,
        retireAfter: row.retireAfter === null
          ? null
          : new Date(row.retireAfter).toISOString(),
      }))), "utf8")
      .digest("hex");
    return Object.freeze({
      jwks: Object.freeze({ keys }),
      version,
    });
  }

  async function insertSigningKey(
    manager: EntityManager,
    material: ReturnType<typeof createSigningKeyMaterial>,
    now: Date,
  ) {
    await manager.getRepository<OAuthSigningKeyRow>(
      oauthSigningKeyEntityName,
    ).insert({
      keyId: material.keyId,
      publicJwk: JSON.stringify(material.publicValue),
      protectedPrivateJwk: protectCredential(
        protection,
        "oauth-signing-key",
        material.keyId,
        Buffer.from(JSON.stringify(material.privateJwk), "utf8"),
      ),
      protectionKeyId: protection.protectionKeyId,
      createdAt: now,
      activatedAt: now,
      retireAfter: null,
      revokedAt: null,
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
      const material = createSigningKeyMaterial();
      await options.dataSource.transaction("SERIALIZABLE", async (manager) => {
        const now = await databaseTime(manager);
        const retireAfter = new Date(
          now.getTime() + (input.overlapSeconds * 1_000),
        );
        const repository = manager.getRepository<OAuthSigningKeyRow>(
          oauthSigningKeyEntityName,
        );
        if ((await activeRows(manager)).length >= maximumProviderSigningKeys) {
          throw new TypeError(
            "OAuth provider signing-key configuration exceeds its limit.",
          );
        }
        await repository.update(
          { retireAfter: IsNull(), revokedAt: IsNull() },
          { retireAfter },
        );
        await insertSigningKey(manager, material, now);
      });
      return Object.freeze({ keyId: material.keyId });
    },

    async ensureProviderSigningKey() {
      let lastError: unknown;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const material = createSigningKeyMaterial();
        try {
          return await options.dataSource.transaction(
            "SERIALIZABLE",
            async (manager) => {
              const existing = (await activeRows(manager))[0];
              if (existing !== undefined) {
                return Object.freeze({ keyId: existing.keyId });
              }
              const now = await databaseTime(manager);
              await insertSigningKey(manager, material, now);
              return Object.freeze({ keyId: material.keyId });
            },
          );
        } catch (error) {
          lastError = error;
          const existing = (await activeRows())[0];
          if (existing !== undefined) {
            return Object.freeze({ keyId: existing.keyId });
          }
          // A competing bootstrap transaction may still be committing.
          if (attempt < 2) {
            await delay(10 * 2 ** attempt + Math.floor(Math.random() * 10));
          }
        }
      }
      throw lastError;
    },

    loadProviderSnapshot,

    async loadProviderJwks(
      manager = options.dataSource.manager,
    ): Promise<JWKS> {
      const snapshot = await loadProviderSnapshot(manager);
      const keys = snapshot.jwks.keys.map((key) => ({ ...key }));
      Object.freeze(keys);
      return Object.freeze({ keys });
    },

    async loadPublicJwks(manager = options.dataSource.manager): Promise<JWKS> {
      const rows = await activeRows(manager);
      const keys = rows.map((row) => Object.freeze(
        publicJwk(parseJwk(row.publicJwk)),
      ));
      Object.freeze(keys);
      return Object.freeze({ keys });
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
