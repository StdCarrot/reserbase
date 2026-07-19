import type {
  AuthAdapter,
  RevokeSessionInput,
} from "@reserbase/core";
import type { DataSource } from "typeorm";

import { createProtocolProvider } from "./protocol-provider.js";

export interface PublicAuthClient {
  readonly clientId: string;
  readonly redirectUris: readonly string[];
}

export interface CreateAuthAdapterOptions {
  readonly dataSource: DataSource;
  readonly credentialProtectionKey: Uint8Array;
  readonly issuer: string;
  readonly publicClients: readonly PublicAuthClient[];
}

export function createAuthAdapter(
  options: CreateAuthAdapterOptions,
): AuthAdapter {
  const provider = createProtocolProvider(options);
  const authAdapter = Object.freeze({
    managementCapabilities: Object.freeze([]),
    async resolve(_request: Request) {
      return {
        principal: { kind: "anonymous" as const },
        permissions: [],
      };
    },
    async revokeSession({ sessionId }: RevokeSessionInput) {
      await provider.Session.adapter.destroy(sessionId);
    },
  } satisfies AuthAdapter);

  return authAdapter;
}
