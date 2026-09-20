import {
  createAuthAdapter,
  createAuthInteractionService,
  createExchangeCredentialService,
  createOAuthSigningKeyService,
} from "@reserbase/auth";
import {
  createReserbase,
  type ProbeResult,
  type ReserbaseConfig,
} from "@reserbase/core";
import {
  composeReserbaseProxy,
  createNextAuthInteractionRenderer,
  createNextReserbase,
} from "@reserbase/next";
import {
  createPublicMountPaths,
  createReserbaseServer,
} from "@reserbase/server";

import {
  getReferenceDataSource,
  initializeReferenceDataSource,
} from "./data-source.js";
import {
  resolveReferenceCredentialProtectionKey,
} from "./credential-protection-key.js";
import {
  createTypeOrmExchangeCredentialRepository,
} from "@reserbase/typeorm";

function available(componentName: string): ProbeResult {
  return Object.freeze({
    components: Object.freeze([
      Object.freeze({ name: componentName, status: "available" as const }),
    ]),
  });
}

function createReferenceReserbase() {
  const dataSource = getReferenceDataSource();
  const compositionId = crypto.randomUUID();
  const publicMountPaths = createPublicMountPaths();
  const authIssuer = process.env.RESERBASE_AUTH_ISSUER
    ?? "http://localhost:3000/api/reserbase/auth";
  const authIssuerUrl = new URL(authIssuer);
  const authInteractionBasePath = `${
    authIssuerUrl.pathname.replace(/\/$/u, "")
  }/interactions`;
  const authAdapter = createAuthAdapter({
    credentialProtectionKey: getCredentialProtectionKey(),
    dataSource,
    issuer: authIssuer,
    publicClients: [{
      clientId: "reserbase-reference-public",
      redirectUris: ["http://localhost:3000/auth/callback"],
    }],
  });
  let exchangeCredentials: ReturnType<
    typeof createExchangeCredentialService
  > | undefined;
  const resolveExchangeCredentials = async () => {
    await initializeReferenceDataSource();
    if (exchangeCredentials !== undefined) return exchangeCredentials;
    const signingKeys = createOAuthSigningKeyService({
      credentialProtectionKey: getCredentialProtectionKey(),
      dataSource,
    });
    if ((await signingKeys.loadProviderJwks()).keys.length === 0) {
      await signingKeys.rotate({ overlapSeconds: 15 * 60 });
    }
    exchangeCredentials = createExchangeCredentialService({
      audience: new URL("/api/reserbase/v1", authIssuer).href,
      credentialProtectionKey: getCredentialProtectionKey(),
      issuer: authIssuer,
      permissionVersion: async () => 0,
      repository: createTypeOrmExchangeCredentialRepository(dataSource),
      signingKeys,
    });
    return exchangeCredentials;
  };
  const coreConfig = Object.freeze({
    authAdapter,
    requestEnvironment: {
      async resolve(request) {
        return {
          locale: request.headers.get("accept-language")?.split(",")[0] ?? "en",
          timeZone: "UTC",
          requestId: request.headers.get("x-request-id") ?? crypto.randomUUID(),
        };
      },
    },
    healthProbe: {
      async check() {
        return dataSource.isInitialized
          ? available("reference-database")
          : {
              components: [{
                name: "reference-database",
                status: "unavailable",
                errorCode: "DATABASE_NOT_INITIALIZED",
              }],
            };
      },
    },
    readinessProbe: {
      async check() {
        return dataSource.isInitialized
          ? available("reference-database")
          : {
              components: [{
                name: "reference-database",
                status: "unavailable",
                errorCode: "DATABASE_NOT_INITIALIZED",
              }],
            };
      },
    },
  } satisfies ReserbaseConfig);
  const core = createReserbase(coreConfig);
  const authInteractionService = createAuthInteractionService({
    identity: authAdapter.identity,
    interactionBasePath: authInteractionBasePath,
    permissionVersion: async () => 0,
  });
  const server = createReserbaseServer({
    core,
    dataSource,
    auth: {
      issuerPath: new URL(authIssuer).pathname.replace(/\/$/u, ""),
      handle: authAdapter.oauth.handle,
    },
    credentialExchange: {
      path: `${new URL(authIssuer).pathname.replace(/\/$/u, "")}/exchange`,
      async exchange(input) {
        return (await resolveExchangeCredentials())
          .exchangeApiCredential(input);
      },
    },
    authInteractions: {
      basePath: authInteractionBasePath,
      oauth: authAdapter.oauth.interactions,
      publicOrigin: authIssuerUrl.origin,
      renderer: createNextAuthInteractionRenderer(),
      service: authInteractionService,
    },
    publicMountPaths,
    decorateResponse(response) {
      response.headers.set(
        "x-reserbase-reference-composition",
        compositionId,
      );
      return response;
    },
    initializeDataSource: initializeReferenceDataSource,
  });
  const next = createNextReserbase({ server });
  const proxy = composeReserbaseProxy(next);

  return Object.freeze({
    authAdapter,
    authInteractionService,
    core,
    coreConfig,
    dataSource,
    publicMountPaths,
    server,
    next,
    proxy,
  });
}

const referenceReserbaseKey = Symbol.for(
  "@reserbase/reference-next/composition/0.0.0",
);
const credentialProtectionKey = Symbol.for(
  "@reserbase/reference-next/credential-protection-key/0.0.0",
);
const globalCompositions = globalThis as typeof globalThis & {
  [key: symbol]: unknown;
};

function getCredentialProtectionKey() {
  const existing = globalCompositions[credentialProtectionKey];
  if (existing !== undefined) {
    return existing as Uint8Array;
  }
  const key = resolveReferenceCredentialProtectionKey(
    process.env.RESERBASE_CREDENTIAL_PROTECTION_KEY,
  );
  globalCompositions[credentialProtectionKey] = key;
  return key;
}

export const referenceReserbase = (
  globalCompositions[referenceReserbaseKey] ??= createReferenceReserbase()
) as ReturnType<typeof createReferenceReserbase>;

export const coreReserbase = referenceReserbase.core;
export const referenceServerReserbase = referenceReserbase.server;
export const referenceNextReserbase = referenceReserbase.next;
export const referenceProxy = referenceReserbase.proxy;
