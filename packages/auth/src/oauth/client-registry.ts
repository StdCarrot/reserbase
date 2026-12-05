import {
  createHash,
  randomBytes,
} from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import type { ClientMetadata } from "oidc-provider";
import { IsNull, type DataSource, type EntityManager } from "typeorm";
import type { PublicCursorQuery } from "@reserbase/core";

import { runBoundDatabaseTransaction, runDatabaseTransaction } from "../database-operation.js";
import {
  createCredentialProtectionContext,
  protectCredential,
  unprotectCredential,
} from "../credentials/credential-protection.js";
import {
  hashPassword,
  verifyPassword,
} from "../credentials/password.js";
import {
  boundedManagementQuery,
  managementPage,
} from "./management-page.js";

const oauthClientEntityName = "ReserbaseOAuthClient";
const clientIdPattern = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$/u;
const scopePattern = /^[A-Za-z][A-Za-z0-9:._-]{0,127}$/u;
const allowedGrantTypes = new Set([
  "authorization_code",
  "refresh_token",
  "client_credentials",
]);
const maximumProviderClients = 1_024;
const maximumProviderRecordBytes = 65_536;

type OAuthClientRow = {
  clientId: string;
  clientType: "PUBLIC" | "CONFIDENTIAL";
  redirectUris: string;
  grantTypes: string;
  scopes: string;
  clientSecretHash: string | null;
  protectedClientSecret: string | null;
  protectionKeyId: string | null;
  createdAt: Date;
  updatedAt: Date;
  revokedAt: Date | null;
};

export type OAuthClientRegistration = Readonly<{
  clientId: string;
  clientType: "PUBLIC" | "CONFIDENTIAL";
  redirectUris: readonly string[];
  grantTypes: readonly (
    | "authorization_code"
    | "refresh_token"
    | "client_credentials"
  )[];
  scopes: readonly string[];
}>;

async function databaseTime(manager: EntityManager) {
  const query = manager.connection.options.type === "mysql"
    ? "SELECT ROUND(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000) AS value"
    : manager.connection.options.type === "postgres"
      ? `SELECT CURRENT_TIMESTAMP AS "value"`
      : "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS value";
  const rows = await manager.query(query) as Array<{ value: unknown }>;
  if (manager.connection.options.type === "mysql") {
    const milliseconds = Number(rows[0]?.value);
    if (!Number.isSafeInteger(milliseconds)) {
      throw new TypeError("Database time is invalid.");
    }
    return new Date(milliseconds);
  }
  const value = rows[0]?.value;
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) {
    throw new TypeError("Database time is invalid.");
  }
  return date;
}

function snapshotStrings(
  values: readonly string[],
  label: string,
  validate: (value: string) => boolean,
  maximum = 64,
) {
  if (
    !Array.isArray(values)
    || values.length > maximum
    || values.some((value) => typeof value !== "string" || !validate(value))
    || new Set(values).size !== values.length
  ) {
    throw new TypeError(`${label} are invalid.`);
  }
  return Object.freeze([...values]);
}

function validateRedirectUri(value: string) {
  try {
    const url = new URL(value);
    return (
      url.href === value
      && url.hash === ""
      && (
        url.protocol === "https:"
        || (
          url.protocol === "http:"
          && (url.hostname === "127.0.0.1" || url.hostname === "localhost")
        )
      )
    );
  } catch {
    return false;
  }
}

function parseArray(value: string, label: string) {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (
      !Array.isArray(parsed)
      || parsed.some((entry) => typeof entry !== "string")
    ) {
      throw new TypeError();
    }
    return Object.freeze([...parsed] as string[]);
  } catch (error) {
    throw new TypeError(`Stored OAuth ${label} are invalid.`, {
      cause: error,
    });
  }
}

function normalizedRegistration(input: OAuthClientRegistration) {
  if (!clientIdPattern.test(input.clientId)) {
    throw new TypeError("OAuth client identifier is invalid.");
  }
  if (input.clientType !== "PUBLIC" && input.clientType !== "CONFIDENTIAL") {
    throw new TypeError("OAuth client type is invalid.");
  }
  const redirectUris = snapshotStrings(
    input.redirectUris,
    "OAuth redirect URIs",
    validateRedirectUri,
    32,
  );
  const grantTypes = snapshotStrings(
    input.grantTypes,
    "OAuth grant types",
    (value) => allowedGrantTypes.has(value),
    3,
  );
  const scopes = snapshotStrings(
    input.scopes,
    "OAuth scopes",
    (value) => scopePattern.test(value),
  );
  if (
    grantTypes.length === 0
    || scopes.length === 0
    || (
      grantTypes.includes("authorization_code")
      && redirectUris.length === 0
    )
    || (
      grantTypes.includes("client_credentials")
      && input.clientType !== "CONFIDENTIAL"
    )
    || (
      input.clientType === "PUBLIC"
      && grantTypes.includes("client_credentials")
    )
  ) {
    throw new TypeError("OAuth client grant configuration is invalid.");
  }
  const providerConfiguration = {
    client_id: input.clientId,
    redirect_uris: [...redirectUris],
    grant_types: [...grantTypes],
    response_types: grantTypes.includes("authorization_code") ? ["code"] : [],
    token_endpoint_auth_method: input.clientType === "PUBLIC"
      ? "none"
      : "client_secret_basic",
    ...(input.clientType === "PUBLIC"
      ? {}
      : { client_secret: "A".repeat(43) }),
    id_token_signed_response_alg: "ES256",
    scope: scopes.join(" "),
  };
  if (
    Buffer.byteLength(JSON.stringify(providerConfiguration))
    > maximumProviderRecordBytes
  ) {
    throw new TypeError("OAuth provider client configuration exceeds its limit.");
  }
  return Object.freeze({ grantTypes, redirectUris, scopes });
}

function providerClientRows(
  manager: EntityManager,
) {
  return manager.getRepository<OAuthClientRow>(oauthClientEntityName).find({
    where: { revokedAt: IsNull() },
    order: { clientId: "ASC" },
    take: maximumProviderClients + 1,
  });
}

function requireProviderClientRow(
  row: OAuthClientRow,
  protection: ReturnType<typeof createCredentialProtectionContext>,
) {
  if (
    !clientIdPattern.test(row.clientId)
    || (row.clientType !== "PUBLIC" && row.clientType !== "CONFIDENTIAL")
  ) {
    throw new TypeError("Stored OAuth client configuration is invalid.");
  }
  const redirectUris = snapshotStrings(
    parseArray(row.redirectUris, "redirect URIs"),
    "Stored OAuth redirect URIs",
    validateRedirectUri,
    32,
  );
  const grantTypes = snapshotStrings(
    parseArray(row.grantTypes, "grant types"),
    "Stored OAuth grant types",
    (value) => allowedGrantTypes.has(value),
    3,
  );
  const scopes = snapshotStrings(
    parseArray(row.scopes, "scopes"),
    "Stored OAuth scopes",
    (value) => scopePattern.test(value),
  );
  if (
    grantTypes.length === 0
    || scopes.length === 0
    || (
      grantTypes.includes("authorization_code")
      && redirectUris.length === 0
    )
    || (
      grantTypes.includes("client_credentials")
      && row.clientType !== "CONFIDENTIAL"
    )
  ) {
    throw new TypeError("Stored OAuth client grant configuration is invalid.");
  }
  const hasProtectedSecret = row.protectedClientSecret !== null
    && row.protectionKeyId !== null;
  if (
    (row.clientType === "PUBLIC" && (
      row.clientSecretHash !== null
      || row.protectedClientSecret !== null
      || row.protectionKeyId !== null
    ))
    || (row.clientType === "CONFIDENTIAL" && (
      row.clientSecretHash === null
      || !hasProtectedSecret
    ))
  ) {
    throw new TypeError(
      "Stored OAuth client credential configuration is invalid.",
    );
  }
  let clientSecret: string | undefined;
  if (hasProtectedSecret) {
    const plaintext = unprotectCredential(
      protection,
      "oauth-client-secret",
      row.clientId,
      row.protectionKeyId!,
      row.protectedClientSecret!,
    );
    try {
      clientSecret = plaintext.toString("utf8");
      if (!/^[A-Za-z0-9_-]{43}$/u.test(clientSecret)) {
        throw new TypeError("Stored OAuth client secret is invalid.");
      }
    } finally {
      plaintext.fill(0);
    }
  }
  const providerRedirectUris = [...redirectUris];
  const providerGrantTypes = [...grantTypes];
  const providerResponseTypes: NonNullable<ClientMetadata["response_types"]> =
    grantTypes.includes("authorization_code") ? ["code"] : [];
  Object.freeze(providerRedirectUris);
  Object.freeze(providerGrantTypes);
  Object.freeze(providerResponseTypes);
  return Object.freeze({
    client_id: row.clientId,
    redirect_uris: providerRedirectUris,
    grant_types: providerGrantTypes,
    response_types: providerResponseTypes,
    token_endpoint_auth_method: row.clientType === "PUBLIC"
      ? "none" as const
      : "client_secret_basic" as const,
    ...(clientSecret === undefined ? {} : { client_secret: clientSecret }),
    id_token_signed_response_alg: "ES256" as const,
    scope: scopes.join(" "),
  } satisfies ClientMetadata);
}

export function createOAuthClientRegistry(options: Readonly<{
  credentialProtectionKey: Uint8Array;
  dataSource: DataSource;
  administrativeManager?: EntityManager;
}>) {
  const protection = createCredentialProtectionContext(
    options.credentialProtectionKey,
  );

  async function activeRow(clientId: string) {
    return options.dataSource.getRepository<OAuthClientRow>(
      oauthClientEntityName,
    ).findOne({
      where: { clientId, revokedAt: IsNull() },
    });
  }

  async function loadProviderSnapshot(
    manager = options.dataSource.manager,
  ) {
    const rows = await providerClientRows(manager);
    if (rows.length > maximumProviderClients) {
      throw new TypeError(
        "OAuth provider client configuration exceeds its limit.",
      );
    }
    const clients = Object.freeze(rows.map((row) => (
      requireProviderClientRow(row, protection)
    )));
    const version = createHash("sha256")
      .update("reserbase/oauth-provider-clients/v1\0", "utf8")
      .update(JSON.stringify(rows.map((row) => Object.freeze({
        clientId: row.clientId,
        clientType: row.clientType,
        grantTypes: row.grantTypes,
        redirectUris: row.redirectUris,
        scopes: row.scopes,
        updatedAt: new Date(row.updatedAt).toISOString(),
      }))), "utf8")
      .digest("hex");
    return Object.freeze({ clients, version });
  }

  return Object.freeze({
    async list(query: PublicCursorQuery) {
      const bounded = boundedManagementQuery(query);
      const builder = options.dataSource.getRepository<OAuthClientRow>(
        oauthClientEntityName,
      ).createQueryBuilder("client")
        .orderBy("client.clientId", "ASC")
        .take(bounded.limit + 1);
      if (bounded.cursorIdentifier !== null) {
        builder.andWhere("client.clientId > :cursorIdentifier", {
          cursorIdentifier: bounded.cursorIdentifier,
        });
      }
      const rows = await builder.getMany();
      return managementPage(rows.map((row) => Object.freeze({
        clientId: row.clientId,
        clientType: row.clientType,
        redirectUris: parseArray(row.redirectUris, "redirect URIs"),
        grantTypes: parseArray(row.grantTypes, "grant types"),
        scopes: parseArray(row.scopes, "scopes"),
        createdAt: new Date(row.createdAt).toISOString(),
        updatedAt: new Date(row.updatedAt).toISOString(),
        revokedAt: row.revokedAt === null
          ? null
          : new Date(row.revokedAt).toISOString(),
      })), bounded.limit, (row) => row.clientId);
    },

    async register(input: OAuthClientRegistration) {
      const { grantTypes, redirectUris, scopes } = normalizedRegistration(input);
      const clientSecret = input.clientType === "CONFIDENTIAL"
        ? randomBytes(32).toString("base64url")
        : undefined;
      const clientSecretHash = clientSecret === undefined
        ? null
        : await hashPassword(clientSecret);
      const protectedClientSecret = clientSecret === undefined
        ? null
        : protectCredential(
            protection,
            "oauth-client-secret",
            input.clientId,
            Buffer.from(clientSecret, "utf8"),
          );
      await runBoundDatabaseTransaction(options.dataSource, options.administrativeManager, async (manager) => {
        const now = await databaseTime(manager);
        const repository = manager.getRepository<OAuthClientRow>(
          oauthClientEntityName,
        );
        const activeClientCount = await repository.count({
          where: { revokedAt: IsNull() },
        });
        if (activeClientCount >= maximumProviderClients) {
          throw new TypeError(
            "OAuth provider client configuration exceeds its limit.",
          );
        }
        await repository.insert({
            clientId: input.clientId,
            clientType: input.clientType,
            redirectUris: JSON.stringify(redirectUris),
            grantTypes: JSON.stringify(grantTypes),
            scopes: JSON.stringify(scopes),
            clientSecretHash,
            protectedClientSecret,
            protectionKeyId: clientSecret === undefined
              ? null
              : protection.protectionKeyId,
            createdAt: now,
            updatedAt: now,
            revokedAt: null,
        });
      }, "SERIALIZABLE");
      return Object.freeze({
        clientId: input.clientId,
        ...(clientSecret === undefined ? {} : { clientSecret }),
      });
    },

    async ensurePublicClient(input: OAuthClientRegistration) {
      if (input.clientType !== "PUBLIC") {
        throw new TypeError("Seeded OAuth client must be public.");
      }
      const { grantTypes, redirectUris, scopes } = normalizedRegistration(input);
      let lastError: unknown;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          await runDatabaseTransaction(
            options.dataSource,
            async (manager) => {
              const repository = manager.getRepository<OAuthClientRow>(
                oauthClientEntityName,
              );
              const existing = await repository.findOneBy({
                clientId: input.clientId,
              });
              if (existing !== null) return;
              const activeClientCount = await repository.count({
                where: { revokedAt: IsNull() },
              });
              if (activeClientCount >= maximumProviderClients) {
                throw new TypeError(
                  "OAuth provider client configuration exceeds its limit.",
                );
              }
              const now = await databaseTime(manager);
              await repository.insert({
                clientId: input.clientId,
                clientType: "PUBLIC",
                redirectUris: JSON.stringify(redirectUris),
                grantTypes: JSON.stringify(grantTypes),
                scopes: JSON.stringify(scopes),
                clientSecretHash: null,
                protectedClientSecret: null,
                protectionKeyId: null,
                createdAt: now,
                updatedAt: now,
                revokedAt: null,
              });
            },
            "SERIALIZABLE",
          );
          return;
        } catch (error) {
          lastError = error;
          const existing = await options.dataSource
            .getRepository<OAuthClientRow>(oauthClientEntityName)
            .findOneBy({ clientId: input.clientId });
          if (existing !== null) return;
          // A competing bootstrap transaction may still be committing.
          if (attempt < 2) {
            await delay(10 * 2 ** attempt + Math.floor(Math.random() * 10));
          }
        }
      }
      throw lastError;
    },

    async resolveRedirectUri(clientId: string, redirectUri: string) {
      const row = await activeRow(clientId);
      if (
        row === null
        || !parseArray(row.redirectUris, "redirect URIs").includes(redirectUri)
      ) {
        throw new TypeError("Redirect URI is not registered for this client.");
      }
      return redirectUri;
    },

    async verifyClientSecret(clientId: string, clientSecret: string) {
      const row = await activeRow(clientId);
      return row?.clientSecretHash === null || row?.clientSecretHash === undefined
        ? false
        : verifyPassword(row.clientSecretHash, clientSecret);
    },

    async revoke(clientId: string) {
      return runBoundDatabaseTransaction(options.dataSource, options.administrativeManager, async (manager) => {
        const now = await databaseTime(manager);
        const result = await manager.getRepository<OAuthClientRow>(
          oauthClientEntityName,
        )
          .update({ clientId, revokedAt: IsNull() }, {
            protectedClientSecret: null,
            protectionKeyId: null,
            revokedAt: now,
            updatedAt: now,
          });
        return result.affected === 1;
      });
    },

    loadProviderSnapshot,

    async loadProviderClients(
      manager = options.dataSource.manager,
    ): Promise<readonly ClientMetadata[]> {
      return (await loadProviderSnapshot(manager)).clients;
    },
  });
}

export type OAuthClientRegistry = ReturnType<
  typeof createOAuthClientRegistry
>;
