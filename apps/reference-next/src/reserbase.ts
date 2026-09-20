import {
  createAuthAdapter,
  createAuthInteractionService,
  createExchangeCredentialService,
  createOAuthSigningKeyService,
  verifyBearerAccessToken,
} from "@reserbase/auth";
import {
  createDavHeaderAuthenticator,
} from "@reserbase/caldav";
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
  createAuthorizedCalDavBookingOperations,
  createBookingService,
  createPublicAuthorizationService,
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
  createTypeOrmCalendarRepository,
  createTypeOrmExchangeCredentialRepository,
  createTypeOrmPublicAuthorizationStateRepository,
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
    resourceScopes: ["api:read", "api:write", "calendar:read", "calendar:write"],
  });
  let exchangeCredentials: ReturnType<
    typeof createExchangeCredentialService
  > | undefined;
  let signingKeys: ReturnType<typeof createOAuthSigningKeyService> | undefined;
  const resolveSigningKeys = async () => {
    await initializeReferenceDataSource();
    if (signingKeys !== undefined) return signingKeys;
    signingKeys = createOAuthSigningKeyService({
      credentialProtectionKey: getCredentialProtectionKey(),
      dataSource,
    });
    if ((await signingKeys.loadProviderJwks()).keys.length === 0) {
      await signingKeys.rotate({ overlapSeconds: 15 * 60 });
    }
    return signingKeys;
  };
  const resolveExchangeCredentials = async () => {
    await initializeReferenceDataSource();
    if (exchangeCredentials !== undefined) return exchangeCredentials;
    exchangeCredentials = createExchangeCredentialService({
      audience: new URL("/api/reserbase/v1", authIssuer).href,
      credentialProtectionKey: getCredentialProtectionKey(),
      issuer: authIssuer,
      permissionVersion: async () => 0,
      repository: createTypeOrmExchangeCredentialRepository(dataSource),
      signingKeys: await resolveSigningKeys(),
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
  const caldavAuthenticate = createDavHeaderAuthenticator({
    async verifyApplicationPassword(input) {
      const verified = await (
        await resolveExchangeCredentials()
      ).verifyCalDavBasic(input);
      return verified === undefined
        ? undefined
        : Object.freeze({
            credentialId: verified.applicationPasswordId,
            organizationId: verified.organizationId,
            principalId: verified.principalId,
            scopes: verified.scopes.filter((scope): scope is
              "calendar:read" | "calendar:write" => (
              scope === "calendar:read" || scope === "calendar:write"
            )),
          });
    },
    async verifyBearer(bearerToken) {
      try {
        const verified = await verifyBearerAccessToken(bearerToken, {
          audience: new URL("/api/reserbase/v1", authIssuer).href,
          issuer: authIssuer,
          permissionVersion: async () => 0,
          signingKeys: await resolveSigningKeys(),
        });
        const scopes = verified.scope.split(" ").filter((scope): scope is
          "calendar:read" | "calendar:write" => (
          scope === "calendar:read" || scope === "calendar:write"
        ));
        if (
          verified.organizationId === undefined
          || verified.sessionOrCredentialId === undefined
          || scopes.length === 0
        ) {
          return undefined;
        }
        return Object.freeze({
          credentialId: verified.sessionOrCredentialId,
          organizationId: verified.organizationId,
          principalId: verified.principalId,
          scopes: Object.freeze(scopes),
        });
      } catch {
        return undefined;
      }
    },
  });
  let bookingService: ReturnType<typeof createBookingService> | undefined;
  const resolveBookingService = async () => {
    await initializeReferenceDataSource();
    return bookingService ??= createBookingService({ dataSource });
  };
  let authorization: ReturnType<
    typeof createPublicAuthorizationService
  > | undefined;
  const resolveAuthorization = async () => {
    await initializeReferenceDataSource();
    return authorization ??= createPublicAuthorizationService({
      state: createTypeOrmPublicAuthorizationStateRepository(dataSource),
    });
  };
  const caldavBookingOperations = createAuthorizedCalDavBookingOperations({
    authorization: {
      async authorize(context, definition, target) {
        return (await resolveAuthorization()).authorize(
          context,
          definition,
          target,
        );
      },
    },
    services: {
      async create(context, command) {
        return (await resolveBookingService()).createPublic(context, command);
      },
      async reschedule(context, command) {
        return (await resolveBookingService()).reschedulePublic(
          context,
          command,
        );
      },
      async cancel(context, command) {
        return (await resolveBookingService()).cancelPublic(context, command);
      },
    },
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
    caldav: {
      authenticate: caldavAuthenticate,
      bookingOperations: caldavBookingOperations,
      async requestContext(auth, request) {
        await initializeReferenceDataSource();
        const membership = await dataSource
          .getRepository("ReserbaseMembership")
          .findOneBy({
            organizationId: auth.organizationId,
            principalId: auth.principalId,
            state: "ACTIVE",
          }) as Readonly<{ permissionIds?: unknown }> | null;
        const permissionIds = membership?.permissionIds;
        return Object.freeze({
          locale: request.headers.get("accept-language")?.split(",")[0] ?? "en",
          organizationId: auth.organizationId,
          permissions: Object.freeze(
            Array.isArray(permissionIds)
              ? permissionIds
                  .filter((value): value is string => typeof value === "string")
                  .map((permissionId) => Object.freeze({ permissionId }))
              : [],
          ),
          principal: Object.freeze({
            kind: "principal" as const,
            principalId: auth.principalId,
          }),
          requestId: request.headers.get("x-request-id")
            ?? crypto.randomUUID(),
          sessionId: auth.credentialId,
          timeZone: "UTC",
        });
      },
      store: createTypeOrmCalendarRepository(dataSource),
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
