import {
  StableError,
  requireCreatedOperationScope,
  requireIdentifier,
  type ApplicationResult,
  type PublicCursorQuery,
  type SystemOperationScope,
} from "@reserbase/core";

import type { SystemAuditService } from "../audit/system-audit-service.js";
import { createOneTimeSecretIssuance } from "./one-time-secret-result.js";
import {
  operationResult,
  systemRecordNotFound,
} from "./operation-service-support.js";
import type { PublicMutationExecutor } from "./public-mutation-executor.js";

export interface OAuthClientManagement {
  list(query: PublicCursorQuery): Promise<Readonly<{
    items: readonly unknown[];
    nextCursor: string | null;
  }>>;
  register(input: Readonly<{
    clientId: string;
    clientType: "PUBLIC" | "CONFIDENTIAL";
    redirectUris: readonly string[];
    grantTypes: readonly string[];
    scopes: readonly string[];
  }>): Promise<unknown>;
  revoke(clientId: string): Promise<boolean>;
}

export interface SigningKeyManagement {
  list(query: PublicCursorQuery): Promise<Readonly<{
    items: readonly unknown[];
    nextCursor: string | null;
  }>>;
  rotate(input: Readonly<{ overlapSeconds: number }>): Promise<unknown>;
  revoke(keyId: string): Promise<boolean>;
}

export interface ExternalIdentityManagementRecord {
  readonly externalIdentityId: string;
  readonly issuer: string;
  readonly principalId: string;
  readonly createdAt: string;
  readonly revokedAt: string | null;
}

export interface ExternalIdentityManagement {
  list(query: PublicCursorQuery): Promise<Readonly<{
    items: readonly ExternalIdentityManagementRecord[];
    nextCursor: string | null;
  }>>;
  link(input: Readonly<{
    issuer: string;
    subject: string;
    principalId: string;
  }>): Promise<ExternalIdentityManagementRecord>;
  revoke(externalIdentityId: string): Promise<boolean>;
}

function systemScope(value: SystemOperationScope) {
  const scope = requireCreatedOperationScope(value);
  if (scope.kind !== "SYSTEM") {
    throw new TypeError("OAuth administration requires a system scope.");
  }
  return scope;
}

function body(value: unknown, label: string) {
  if (
    typeof value !== "object"
    || value === null
    || Array.isArray(value)
  ) {
    throw new TypeError(`${label} command is invalid.`);
  }
  return value as Readonly<Record<string, unknown>>;
}

function optionalIdempotencyKey(
  value: Readonly<Record<string, unknown>>,
  label: string,
) {
  if (
    value.idempotencyKey !== undefined
    && typeof value.idempotencyKey !== "string"
  ) {
    throw new TypeError(`${label} idempotency key is invalid.`);
  }
  return value.idempotencyKey as string | undefined;
}

function stringArray(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new TypeError(`${label} is invalid.`);
  }
  return Object.freeze([...value]);
}

function integer(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value)) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value as number;
}

function boundedString(
  value: unknown,
  label: string,
  maximumLength: number,
) {
  if (
    typeof value !== "string"
    || value.length === 0
    || Array.from(value).length > maximumLength
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

function oauthClientIssuance(
  value: unknown,
  resource: Readonly<{
    clientId: string;
    clientType: "PUBLIC" | "CONFIDENTIAL";
    redirectUris: readonly string[];
    grantTypes: readonly string[];
    scopes: readonly string[];
  }>,
) {
  if (
    typeof value !== "object"
    || value === null
    || Array.isArray(value)
  ) {
    throw new TypeError("OAuth client creation result is invalid.");
  }
  const result = value as Readonly<Record<string, unknown>>;
  if (
    result.clientId !== resource.clientId
    || (
      resource.clientType === "CONFIDENTIAL"
      && typeof result.clientSecret !== "string"
    )
    || (
      resource.clientType === "PUBLIC"
      && result.clientSecret !== undefined
    )
  ) {
    throw new TypeError("OAuth client creation result is invalid.");
  }
  return createOneTimeSecretIssuance({
    resource: Object.freeze({
      ...resource,
      redirectUris: Object.freeze([...resource.redirectUris]),
      grantTypes: Object.freeze([...resource.grantTypes]),
      scopes: Object.freeze([...resource.scopes]),
    }),
    secret: resource.clientType === "PUBLIC"
      ? null
      : result.clientSecret as string,
  });
}

function rejectIssuanceIdempotencyKey(
  value: Readonly<Record<string, unknown>>,
) {
  if (value.idempotencyKey !== undefined) {
    throw new StableError(
      "IDEMPOTENCY_NOT_SUPPORTED",
      "One-time secret issuance does not support an idempotency key.",
    );
  }
}

function requireMutationSuccess(value: boolean): null {
  if (!value) {
    throw systemRecordNotFound();
  }
  return null;
}

export function createOAuthManagementOperationServices(config: Readonly<{
  audit: SystemAuditService;
  externalIdentities: ExternalIdentityManagement;
  mutationExecutor: PublicMutationExecutor;
  oauthClients: OAuthClientManagement;
  signingKeys: SigningKeyManagement;
}>) {
  if (
    typeof config !== "object"
    || config === null
    || typeof config.audit?.append !== "function"
    || typeof config.mutationExecutor?.execute !== "function"
    || typeof config.oauthClients?.list !== "function"
    || typeof config.oauthClients?.register !== "function"
    || typeof config.oauthClients?.revoke !== "function"
    || typeof config.signingKeys?.list !== "function"
    || typeof config.signingKeys?.rotate !== "function"
    || typeof config.signingKeys?.revoke !== "function"
    || typeof config.externalIdentities?.list !== "function"
    || typeof config.externalIdentities?.link !== "function"
    || typeof config.externalIdentities?.revoke !== "function"
  ) {
    throw new TypeError("OAuth management operation service configuration is invalid.");
  }

  return Object.freeze({
    oauthClient: Object.freeze({
      async list(
        suppliedScope: SystemOperationScope,
        query: PublicCursorQuery,
      ): Promise<ApplicationResult> {
        systemScope(suppliedScope);
        return operationResult("VALUE", await config.oauthClients.list(query));
      },

      async create(
        suppliedScope: SystemOperationScope,
        suppliedInput: unknown,
      ) {
        const scope = systemScope(suppliedScope);
        const input = body(suppliedInput, "OAuth client");
        rejectIssuanceIdempotencyKey(input);
        const clientId = requireIdentifier(input.clientId);
        const requestValue = Object.freeze({
          clientId,
          clientType: input.clientType as "PUBLIC" | "CONFIDENTIAL",
          redirectUris: stringArray(
            input.redirectUris,
            "OAuth redirect URIs",
          ),
          grantTypes: stringArray(input.grantTypes, "OAuth grant types"),
          scopes: stringArray(input.scopes, "OAuth scopes"),
        });
        const result = oauthClientIssuance(
          await config.oauthClients.register(requestValue),
          requestValue,
        );
        await config.audit.append(scope, {
          action: "auth.oauth-client.created",
          target: { type: "oauth-client", id: clientId },
          changeSummary: { operationId: "oauthClient.create" },
        });
        return result;
      },

      async revoke(
        suppliedScope: SystemOperationScope,
        suppliedInput: unknown,
      ): Promise<ApplicationResult> {
        const scope = systemScope(suppliedScope);
        const input = body(suppliedInput, "OAuth client");
        const clientId = requireIdentifier(input.clientId);
        return config.mutationExecutor.execute(scope, {
          operationId: "oauthClient.revoke",
          idempotencyKey: optionalIdempotencyKey(input, "OAuth client"),
          requestValue: { clientId },
          terminalErrorCodes: ["SYSTEM_RECORD_NOT_FOUND"],
          run: async () => {
            requireMutationSuccess(await config.oauthClients.revoke(clientId));
            await config.audit.append(scope, {
              action: "auth.oauth-client.revoked",
              target: { type: "oauth-client", id: clientId },
              changeSummary: { operationId: "oauthClient.revoke" },
            });
            return { category: "EMPTY", payload: null };
          },
        });
      },
    }),

    signingKey: Object.freeze({
      async list(
        suppliedScope: SystemOperationScope,
        query: PublicCursorQuery,
      ): Promise<ApplicationResult> {
        systemScope(suppliedScope);
        return operationResult("VALUE", await config.signingKeys.list(query));
      },

      async rotate(
        suppliedScope: SystemOperationScope,
        suppliedInput: unknown,
      ): Promise<ApplicationResult> {
        const scope = systemScope(suppliedScope);
        const input = body(suppliedInput, "Signing key");
        const overlapSeconds = integer(
          input.overlapSeconds,
          "Signing-key overlap",
        );
        return config.mutationExecutor.execute(scope, {
          operationId: "signingKey.rotate",
          idempotencyKey: optionalIdempotencyKey(input, "Signing key"),
          requestValue: { overlapSeconds },
          run: async () => {
            const result = await config.signingKeys.rotate({ overlapSeconds });
            const keyId = requireIdentifier(
              (result as Readonly<Record<string, unknown>>).keyId,
            );
            await config.audit.append(scope, {
              action: "auth.signing-key.rotated",
              target: { type: "signing-key", id: keyId },
              changeSummary: { operationId: "signingKey.rotate" },
            });
            return { category: "CREATED", payload: result };
          },
        });
      },

      async revoke(
        suppliedScope: SystemOperationScope,
        suppliedInput: unknown,
      ): Promise<ApplicationResult> {
        const scope = systemScope(suppliedScope);
        const input = body(suppliedInput, "Signing key");
        const keyId = requireIdentifier(input.keyId);
        return config.mutationExecutor.execute(scope, {
          operationId: "signingKey.revoke",
          idempotencyKey: optionalIdempotencyKey(input, "Signing key"),
          requestValue: { keyId },
          terminalErrorCodes: ["SYSTEM_RECORD_NOT_FOUND"],
          run: async () => {
            requireMutationSuccess(await config.signingKeys.revoke(keyId));
            await config.audit.append(scope, {
              action: "auth.signing-key.revoked",
              target: { type: "signing-key", id: keyId },
              changeSummary: { operationId: "signingKey.revoke" },
            });
            return { category: "EMPTY", payload: null };
          },
        });
      },
    }),

    externalIdentity: Object.freeze({
      async list(
        suppliedScope: SystemOperationScope,
        query: PublicCursorQuery,
      ): Promise<ApplicationResult> {
        systemScope(suppliedScope);
        return operationResult(
          "VALUE",
          await config.externalIdentities.list(query),
        );
      },

      async link(
        suppliedScope: SystemOperationScope,
        suppliedInput: unknown,
      ): Promise<ApplicationResult> {
        const scope = systemScope(suppliedScope);
        const input = body(suppliedInput, "External identity");
        const requestValue = Object.freeze({
          issuer: boundedString(
            input.issuer,
            "External identity issuer",
            2_048,
          ),
          subject: boundedString(
            input.subject,
            "External identity subject",
            255,
          ),
          principalId: requireIdentifier(input.principalId),
        });
        return config.mutationExecutor.execute(scope, {
          operationId: "externalIdentity.link",
          idempotencyKey: optionalIdempotencyKey(input, "External identity"),
          requestValue,
          run: async () => {
            const result = await config.externalIdentities.link(requestValue);
            const externalIdentityId = requireIdentifier(
              result.externalIdentityId,
            );
            await config.audit.append(scope, {
              action: "auth.external-identity.linked",
              target: {
                type: "external-identity",
                id: externalIdentityId,
              },
              changeSummary: { operationId: "externalIdentity.link" },
            });
            return { category: "CREATED", payload: result };
          },
        });
      },

      async revoke(
        suppliedScope: SystemOperationScope,
        suppliedInput: unknown,
      ): Promise<ApplicationResult> {
        const scope = systemScope(suppliedScope);
        const input = body(suppliedInput, "External identity");
        const externalIdentityId = requireIdentifier(
          input.externalIdentityId,
        );
        return config.mutationExecutor.execute(scope, {
          operationId: "externalIdentity.revoke",
          idempotencyKey: optionalIdempotencyKey(input, "External identity"),
          requestValue: { externalIdentityId },
          terminalErrorCodes: ["SYSTEM_RECORD_NOT_FOUND"],
          run: async () => {
            requireMutationSuccess(
              await config.externalIdentities.revoke(externalIdentityId),
            );
            await config.audit.append(scope, {
              action: "auth.external-identity.revoked",
              target: {
                type: "external-identity",
                id: externalIdentityId,
              },
              changeSummary: { operationId: "externalIdentity.revoke" },
            });
            return { category: "EMPTY", payload: null };
          },
        });
      },
    }),
  });
}

export type OAuthManagementOperationServices = ReturnType<
  typeof createOAuthManagementOperationServices
>;
