import { randomBytes } from "node:crypto";

import { createDatabaseFixture } from "@reserbase/testing";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
} from "@reserbase/typeorm";
import type { DataSource } from "typeorm";
import { describe, expect, test } from "vitest";

import {
  createOAuthClientRegistry,
  createOAuthSigningKeyService,
} from "../src/index.js";
import { createTypeormOidcAdapter } from "../src/typeorm-oidc-adapter.js";

type MatrixDialect = "postgres" | "mysql" | "sqlite";

describe("OAuth persistence matrix", () => {
  test.each<MatrixDialect>([
    "postgres",
    "mysql",
    "sqlite",
  ])("persists configuration and serializes adapter initialization on %s", async (
    dialect,
  ) => {
    const fixture = await createDatabaseFixture(dialect);
    const namespace = dialect === "postgres"
      ? createDatabaseNamespace({
          dialect: "postgres",
          schema: "oauth_matrix",
        })
      : dialect === "mysql"
        ? createDatabaseNamespace({
            dialect: "mysql",
            tablePrefix: "oauth_matrix_",
          })
        : createDatabaseNamespace({
            dialect: "sqlite",
            tablePrefix: "oauth_matrix_",
          });
    const configuration = createReserbaseDataSourceConfiguration(namespace);
    const protectionKey = randomBytes(32);
    let first: DataSource | undefined;
    let second: DataSource | undefined;

    try {
      first = fixture.createDataSource(configuration);
      await first.initialize();
      await first.runMigrations();
      await first.getRepository("ReserbasePrincipal").insert({
        principalId: "oauth-matrix-principal",
        kind: "principal",
      });

      const clients = createOAuthClientRegistry({
        credentialProtectionKey: protectionKey,
        dataSource: first,
      });
      const registration = await clients.register({
        clientId: "oauth-matrix-client",
        clientType: "CONFIDENTIAL",
        redirectUris: [],
        grantTypes: ["client_credentials"],
        scopes: ["api:read"],
      });
      expect(registration.clientSecret).toEqual(expect.any(String));
      await expect(clients.verifyClientSecret(
        "oauth-matrix-client",
        registration.clientSecret!,
      )).resolves.toBe(true);

      const signingKeys = createOAuthSigningKeyService({
        credentialProtectionKey: protectionKey,
        dataSource: first,
      });
      await signingKeys.rotate({ overlapSeconds: 900 });
      await expect(signingKeys.loadPublicJwks()).resolves.toMatchObject({
        keys: [expect.objectContaining({ alg: "ES256", kty: "EC" })],
      });

      if (dialect === "sqlite") {
        second = first;
      } else {
        second = fixture.createDataSource({
          ...configuration,
          migrations: [],
        });
        await second.initialize();
      }
      const firstAdapter = createTypeormOidcAdapter(
        first,
        protectionKey,
      )("AccessToken");
      const secondAdapter = createTypeormOidcAdapter(
        second,
        protectionKey,
      )("AccessToken");
      await Promise.all([
        firstAdapter.upsert("matrix-token-a", { scope: "api:read" }, 300),
        secondAdapter.upsert("matrix-token-b", { scope: "api:read" }, 300),
      ]);

      await expect(firstAdapter.find("matrix-token-a")).resolves.toEqual({
        scope: "api:read",
      });
      await expect(secondAdapter.find("matrix-token-b")).resolves.toEqual({
        scope: "api:read",
      });
    } finally {
      try {
        if (second !== first && second?.isInitialized) await second.destroy();
        if (first?.isInitialized) await first.destroy();
      } finally {
        await fixture.dispose();
      }
    }
  }, 30_000);
});
