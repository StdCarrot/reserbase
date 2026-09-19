import { createAuthAdapter } from "@reserbase/auth";
import {
  createReserbase,
  type ProbeResult,
  type ReserbaseConfig,
} from "@reserbase/core";
import {
  composeReserbaseProxy,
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
  const authAdapter = createAuthAdapter({
    credentialProtectionKey: getCredentialProtectionKey(),
    dataSource,
    issuer: authIssuer,
    publicClients: [{
      clientId: "reserbase-reference-public",
      redirectUris: ["http://localhost:3000/auth/callback"],
    }],
  });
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
  const server = createReserbaseServer({
    core,
    dataSource,
    auth: {
      issuerPath: new URL(authIssuer).pathname.replace(/\/$/u, ""),
      handle: authAdapter.oauth.handle,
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
  const key = crypto.getRandomValues(new Uint8Array(32));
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
