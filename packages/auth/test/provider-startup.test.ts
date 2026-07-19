import { randomBytes } from "node:crypto";

import Provider, { type AdapterPayload } from "oidc-provider";
import { DataSource } from "typeorm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
} from "../../typeorm/src/index.js";

describe("oidc-provider startup with shared TypeORM persistence", () => {
  let dataSource: DataSource;
  const credentialProtectionKey = randomBytes(32);

  beforeEach(async () => {
    const configuration = createReserbaseDataSourceConfiguration(
      createDatabaseNamespace({ dialect: "sqlite", tablePrefix: "provider_" }),
    );
    dataSource = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      entities: [...configuration.entities],
      migrations: [...configuration.migrations],
      synchronize: configuration.synchronize,
    });
    await dataSource.initialize();
    await dataSource.runMigrations();
  });

  afterEach(async () => {
    if (dataSource.isInitialized) {
      await dataSource.destroy();
    }
  });

  test("starts real providers with a deterministic public client and reloads their records", async () => {
    const {
      createProtocolProvider,
      protocolAdapterDataSource,
    } = await import("../src/protocol-provider.js");
    const options = {
      credentialProtectionKey,
      dataSource,
      issuer: "https://auth.reserbase.test",
      publicClients: [{
        clientId: "reserbase-public-test-client",
        redirectUris: ["https://client.reserbase.test/callback"],
      }],
    } as const;

    const provider = createProtocolProvider(options);
    const reloadedProvider = createProtocolProvider(options);

    expect(provider).toBeInstanceOf(Provider);
    expect(reloadedProvider).toBeInstanceOf(Provider);
    await expect(provider.Client.find("reserbase-public-test-client"))
      .resolves.toMatchObject({
        clientId: "reserbase-public-test-client",
        grantTypes: ["authorization_code"],
        redirectUris: ["https://client.reserbase.test/callback"],
        responseTypes: ["code"],
        tokenEndpointAuthMethod: "none",
      });
    expect(protocolAdapterDataSource(provider.AuthorizationCode.adapter))
      .toBe(dataSource);
    expect(protocolAdapterDataSource(reloadedProvider.AuthorizationCode.adapter))
      .toBe(dataSource);

    const codePayload: AdapterPayload = {
      accountId: "principal-1",
      grantId: "grant-1",
      jti: "authorization-code-1",
    };
    const refreshPayload: AdapterPayload = {
      accountId: "principal-1",
      grantId: "grant-1",
      jti: "refresh-token-1",
    };
    await provider.AuthorizationCode.adapter.upsert(
      "authorization-code-1",
      codePayload,
      300,
    );
    await provider.RefreshToken.adapter.upsert(
      "refresh-token-1",
      refreshPayload,
      300,
    );

    await expect(
      reloadedProvider.AuthorizationCode.adapter.find("authorization-code-1"),
    ).resolves.toEqual(codePayload);

    await reloadedProvider.AuthorizationCode.adapter.consume(
      "authorization-code-1",
    );
    await expect(provider.AuthorizationCode.adapter.find("authorization-code-1"))
      .resolves.toMatchObject({
        ...codePayload,
        consumed: expect.any(Number),
      });

    await reloadedProvider.AuthorizationCode.adapter.revokeByGrantId("grant-1");
    await expect(provider.AuthorizationCode.adapter.find("authorization-code-1"))
      .resolves.toBeUndefined();
    await expect(provider.RefreshToken.adapter.find("refresh-token-1"))
      .resolves.toBeUndefined();
  });

  test("keeps real v9 Interaction session credentials out of SQLite", async () => {
    const { createProtocolProvider } = await import(
      "../src/protocol-provider.js"
    );
    const options = {
      credentialProtectionKey,
      dataSource,
      issuer: "https://auth.reserbase.test",
      publicClients: [{
        clientId: "reserbase-public-test-client",
        redirectUris: ["https://client.reserbase.test/callback"],
      }],
    } as const;
    const provider = createProtocolProvider(options);
    const sessionCookie = "real-v9-session-cookie-marker";
    const sessionUid = "real-v9-session-uid-marker";
    const interactionId = "real-v9-interaction-id-marker";
    const session = new provider.Session({
      accountId: "principal-real-v9",
      jti: sessionCookie,
      uid: sessionUid,
    });
    await session.save(300);
    const interaction = new provider.Interaction(interactionId, {
      cid: "interaction-correlation-1",
      params: {
        client_id: "reserbase-public-test-client",
        redirect_uri: "https://client.reserbase.test/callback",
        response_type: "code",
        scope: "openid",
      },
      prompt: {
        details: {},
        name: "login",
        reasons: ["no_session"],
      },
      returnTo: "https://auth.reserbase.test/interaction/resume",
      session,
    });
    await interaction.save(300);

    const rows = await dataSource.query(
      'SELECT * FROM "provider_protocol_record" WHERE "model" = ?',
      ["Interaction"],
    ) as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(sessionCookie);
    expect(JSON.stringify(rows)).not.toContain(sessionUid);
    expect(JSON.stringify(rows)).not.toContain(interactionId);

    const reloadedProvider = createProtocolProvider(options);
    await expect(reloadedProvider.Interaction.find(interactionId))
      .resolves.toMatchObject({
        cid: "interaction-correlation-1",
        jti: interactionId,
        params: {
          client_id: "reserbase-public-test-client",
          redirect_uri: "https://client.reserbase.test/callback",
          response_type: "code",
          scope: "openid",
        },
        prompt: {
          details: {},
          name: "login",
          reasons: ["no_session"],
        },
        returnTo: "https://auth.reserbase.test/interaction/resume",
        session: {
          accountId: "principal-real-v9",
          cookie: sessionCookie,
          uid: sessionUid,
        },
      });
  });
});
