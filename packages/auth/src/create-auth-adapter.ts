import type {
  AuthAdapter,
  RevokeSessionInput,
} from "@reserbase/core";
import type { DataSource } from "typeorm";

import {
  createDefaultIdentityService,
  type DefaultIdentityService,
} from "./default-identity-service.js";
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

export interface DefaultAuthAdapter extends AuthAdapter {
  readonly identity: DefaultIdentityService;
}

function sessionCookie(request: Request) {
  const cookie = request.headers.get("cookie");
  if (cookie === null) {
    return undefined;
  }
  for (const entry of cookie.split(";")) {
    const [name, ...valueParts] = entry.trim().split("=");
    if (name === "reserbase_session") {
      const value = valueParts.join("=");
      return value.length === 0 ? undefined : value;
    }
  }
  return undefined;
}

export function createAuthAdapter(
  options: CreateAuthAdapterOptions,
): DefaultAuthAdapter {
  const provider = createProtocolProvider(options);
  const identity = createDefaultIdentityService(options);
  const authAdapter = Object.freeze({
    identity,
    managementCapabilities: Object.freeze([
      "manage-users",
      "manage-sessions",
      "manage-credentials",
    ] as const),
    async resolve(request: Request) {
      const token = sessionCookie(request);
      if (token !== undefined) {
        const session = await identity.resolveSession({ token });
        if (session !== undefined) {
          return {
            principal: {
              kind: "principal" as const,
              principalId: session.principalId,
            },
            ...(session.organizationId === undefined
              ? {}
              : { organizationId: session.organizationId }),
            sessionId: session.sessionId,
            permissions: [],
          };
        }
      }
      return {
        principal: { kind: "anonymous" as const },
        permissions: [],
      };
    },
    async revokeSession({ sessionId }: RevokeSessionInput) {
      await identity.revokeSession({ sessionId });
      await provider.Session.adapter.destroy(sessionId);
    },
  } satisfies DefaultAuthAdapter);

  return authAdapter;
}
