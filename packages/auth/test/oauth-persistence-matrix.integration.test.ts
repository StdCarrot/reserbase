import { randomBytes } from "node:crypto";

import { createDatabaseFixture } from "@reserbase/testing";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
} from "@reserbase/typeorm";
import type { DataSource } from "typeorm";
import { describe, expect, test } from "vitest";
import { createPublicCursorQuery } from "@reserbase/core";

import {
  createExternalIdentityService,
} from "../src/index.js";
import { createOAuthClientRegistry } from "../src/oauth/client-registry.js";
import { hasActiveOAuthMembership } from "../src/oauth/grant-binding.js";
import { createOAuthSigningKeyService } from "../src/oauth/signing-keys.js";
import { createTypeormOidcAdapter } from "../src/typeorm-oidc-adapter.js";

type MatrixDialect = "postgres" | "mysql" | "sqlite";

describe("OAuth persistence matrix", () => {
  test("matches active OAuth memberships exactly in legacy MySQL schemas", async () => {
    const fixture = await createDatabaseFixture("mysql");
    const namespace = createDatabaseNamespace({ dialect: "mysql", tablePrefix: "oauth_membership_" });
    const dataSource = fixture.createDataSource(createReserbaseDataSourceConfiguration(namespace));
    try {
      await dataSource.initialize();
      await dataSource.query(`ALTER DATABASE \`${fixture.databaseName}\` COLLATE utf8mb4_unicode_ci`);
      await dataSource.runMigrations();
      await dataSource.getRepository("ReserbasePrincipal").insert({ principalId: "Member", kind: "principal" });
      await dataSource.getRepository("ReserbaseOrganization").insert({
        displayName: "Tenant", organizationId: "Tenant", state: "ACTIVE",
      });
      const memberships = dataSource.getRepository("ReserbaseMembership");
      await memberships.insert({
        membershipId: "member", organizationId: "Tenant", permissionIds: [],
        principalId: "Member", roles: ["CUSTOMER"], state: "ACTIVE",
      });
      await expect(hasActiveOAuthMembership(dataSource, "Member", "Tenant")).resolves.toBe(true);
      await expect(hasActiveOAuthMembership(dataSource, "member", "Tenant")).resolves.toBe(false);
      await expect(hasActiveOAuthMembership(dataSource, "Member", "tenant")).resolves.toBe(false);

      await memberships.delete({ membershipId: "member" });
      await memberships.insert({
        membershipId: "noncanonical-member", organizationId: "tenant", permissionIds: [],
        principalId: "member", roles: ["CUSTOMER"], state: "ACTIVE",
      });
      await expect(hasActiveOAuthMembership(dataSource, "member", "tenant")).resolves.toBe(false);
    } finally {
      if (dataSource.isInitialized) await dataSource.destroy();
      await fixture.dispose();
    }
  }, 30_000);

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
            ...(process.env.RESERBASE_STAGE6_MYSQL_NAMESPACE_STRATEGY === "database"
              ? { database: fixture.namespaceDatabaseName }
              : { tablePrefix: "oauth_matrix_" }),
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
      for (const clientId of [
        "oauth-matrix-alpha",
        "oauth-matrix-zulu",
      ]) {
        await clients.register({
          clientId,
          clientType: "PUBLIC",
          redirectUris: [`https://client.example.test/${clientId}`],
          grantTypes: ["authorization_code"],
          scopes: ["openid"],
        });
      }
      const clientPageOne = await clients.list(createPublicCursorQuery({
        limit: 2,
      }));
      const clientPageTwo = await clients.list(createPublicCursorQuery({
        cursor: clientPageOne.nextCursor,
        limit: 2,
      }));
      expect([
        ...clientPageOne.items,
        ...clientPageTwo.items,
      ].map(({ clientId }) => clientId)).toEqual([
        "oauth-matrix-alpha",
        "oauth-matrix-client",
        "oauth-matrix-zulu",
      ]);
      expect(clientPageOne.nextCursor).toEqual(expect.any(String));
      expect(clientPageTwo.nextCursor).toBeNull();
      await expect(clients.revoke("missing-oauth-client")).resolves.toBe(false);
      await expect(clients.revoke("oauth-matrix-zulu")).resolves.toBe(true);
      await expect(clients.revoke("oauth-matrix-zulu")).resolves.toBe(false);

      const signingKeys = createOAuthSigningKeyService({
        credentialProtectionKey: protectionKey,
        dataSource: first,
      });
      await signingKeys.rotate({ overlapSeconds: 900 });
      await signingKeys.rotate({ overlapSeconds: 900 });
      await signingKeys.rotate({ overlapSeconds: 900 });
      const signingPageOne = await signingKeys.list(createPublicCursorQuery({
        limit: 2,
      }));
      const signingPageTwo = await signingKeys.list(createPublicCursorQuery({
        cursor: signingPageOne.nextCursor,
        limit: 2,
      }));
      const listedKeyIds = [
        ...signingPageOne.items,
        ...signingPageTwo.items,
      ].map(({ keyId }) => keyId);
      expect(listedKeyIds).toEqual([...listedKeyIds].sort());
      expect(signingPageOne.nextCursor).toEqual(expect.any(String));
      expect(signingPageTwo.nextCursor).toBeNull();
      await expect(signingKeys.revoke("missing-signing-key")).resolves.toBe(false);
      await expect(signingKeys.revoke(listedKeyIds[0]!)).resolves.toBe(true);
      await expect(signingKeys.revoke(listedKeyIds[0]!)).resolves.toBe(false);
      await expect(signingKeys.loadPublicJwks()).resolves.toMatchObject({
        keys: expect.arrayContaining([
          expect.objectContaining({ alg: "ES256", kty: "EC" }),
        ]),
      });

      const externalIdentities = createExternalIdentityService({
        credentialProtectionKey: protectionKey,
        dataSource: first,
      });
      const issuer = "https://issuer.example.test/exact";
      const exactLink = await externalIdentities.link({
        issuer,
        subject: "external-subject-one",
        principalId: "oauth-matrix-principal",
      });
      const secondLink = await externalIdentities.link({
        issuer,
        subject: "external-subject-two",
        principalId: "oauth-matrix-principal",
      });
      expect(exactLink).toEqual({
        externalIdentityId: expect.any(String),
        issuer,
        principalId: "oauth-matrix-principal",
        createdAt: expect.any(String),
        revokedAt: null,
      });
      expect(secondLink.externalIdentityId).not.toBe(
        exactLink.externalIdentityId,
      );
      await expect(externalIdentities.link({
        issuer,
        subject: "external-subject-one",
        principalId: "oauth-matrix-principal",
      })).rejects.toThrow();
      await expect(externalIdentities.link({
        issuer: "https://different-issuer.example.test/exact",
        subject: "external-subject-one",
        principalId: "oauth-matrix-principal",
      })).resolves.toMatchObject({
        issuer: "https://different-issuer.example.test/exact",
      });

      const issuerPrefix = "https://issuer.example.test/";
      const maximumIssuer = issuerPrefix
        + "i".repeat(2_048 - issuerPrefix.length);
      await expect(externalIdentities.link({
        issuer: maximumIssuer,
        subject: "s".repeat(255),
        principalId: "oauth-matrix-principal",
      })).resolves.toMatchObject({
        issuer: maximumIssuer,
        principalId: "oauth-matrix-principal",
      });
      await expect(externalIdentities.link({
        issuer: `${maximumIssuer}i`,
        subject: "bounded-issuer-subject",
        principalId: "oauth-matrix-principal",
      })).rejects.toThrow("External identity issuer is invalid");
      await expect(externalIdentities.link({
        issuer: "https://issuer.example.test/subject-boundary",
        subject: "s".repeat(256),
        principalId: "oauth-matrix-principal",
      })).rejects.toThrow("External identity subject is invalid");

      const externalPageOne = await externalIdentities.list(
        createPublicCursorQuery({ limit: 2 }),
      );
      const externalPageTwo = await externalIdentities.list(
        createPublicCursorQuery({
          cursor: externalPageOne.nextCursor,
          limit: 2,
        }),
      );
      const listedExternalIds = [
        ...externalPageOne.items,
        ...externalPageTwo.items,
      ].map(({ externalIdentityId }) => externalIdentityId);
      expect(listedExternalIds).toEqual([...listedExternalIds].sort());
      expect(externalPageOne.nextCursor).toEqual(expect.any(String));
      expect(externalPageTwo.nextCursor).toBeNull();
      await expect(externalIdentities.revoke("missing-external"))
        .resolves.toBe(false);
      await expect(externalIdentities.revoke(exactLink.externalIdentityId))
        .resolves.toBe(true);
      await expect(externalIdentities.revoke(exactLink.externalIdentityId))
        .resolves.toBe(false);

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
