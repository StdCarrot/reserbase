import { randomUUID } from "node:crypto";

import {
  StableError,
  createAuditAppendInput,
  requireIdentifier,
  type ApplicationResult,
  type AuditStore,
  type JsonCompatibleValue,
  type TrustedOrganizationContext,
} from "@reserbase/core";

import { createOneTimeSecretIssuance } from "./one-time-secret-result.js";
import {
  operationResult,
  organizationScope,
  type OrganizationMutationSupport,
} from "./operation-service-support.js";

export type CredentialManagementService = Readonly<{
  createApiCredential(input: Readonly<{
    expiresAt?: Date;
    label: string;
    organizationId: string;
    principalId: string;
    scopes: readonly string[];
    subjectKind: "USER" | "SERVICE_PRINCIPAL";
  }>): Promise<unknown>;
  listApiCredentials(input: Readonly<{
    organizationId: string;
    principalId: string;
  }>): Promise<unknown>;
  revokeApiCredential(input: Readonly<{
    credentialId: string;
    organizationId: string;
    principalId: string;
  }>): Promise<boolean>;
  createApplicationPassword(input: Readonly<{
    expiresAt?: Date;
    label: string;
    organizationId: string;
    principalId: string;
  }>): Promise<unknown>;
  listApplicationPasswords(input: Readonly<{
    organizationId: string;
    principalId: string;
  }>): Promise<unknown>;
  revokeApplicationPassword(input: Readonly<{
    applicationPasswordId: string;
    organizationId: string;
    principalId: string;
  }>): Promise<boolean>;
}>;

function actor(context: TrustedOrganizationContext) {
  const scope = organizationScope(context);
  if (scope.principal.kind !== "principal") {
    throw new StableError(
      "AUTHENTICATED_PRINCIPAL_REQUIRED",
      "An authenticated principal is required.",
    );
  }
  return Object.freeze({
    organizationId: scope.organizationId,
    principalId: scope.principal.principalId,
  });
}

function expiry(value: unknown) {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new TypeError("Credential expiry is invalid.");
  }
  const date = new Date(value);
  if (
    Number.isNaN(date.getTime())
    || date.toISOString() !== value
  ) {
    throw new TypeError("Credential expiry is invalid.");
  }
  return date;
}

function body(value: unknown) {
  if (
    typeof value !== "object"
    || value === null
    || Array.isArray(value)
  ) {
    throw new TypeError("Credential operation input is invalid.");
  }
  return value as Readonly<Record<string, unknown>>;
}

function idempotencyKey(value: Readonly<Record<string, unknown>>) {
  if (
    value.idempotencyKey !== undefined
    && typeof value.idempotencyKey !== "string"
  ) {
    throw new TypeError("Credential idempotency key is invalid.");
  }
  return value.idempotencyKey as string | undefined;
}

function notFound(): never {
  throw new StableError(
    "TENANT_RECORD_NOT_FOUND",
    "The requested credential was not found.",
  );
}

function issuance(value: unknown) {
  if (
    typeof value !== "object"
    || value === null
    || Array.isArray(value)
  ) {
    throw new TypeError("Credential creation result is invalid.");
  }
  const result = value as Readonly<Record<string, unknown>>;
  if (
    Object.keys(result).length !== 2
    || !Object.hasOwn(result, "credential")
    || !Object.hasOwn(result, "secret")
  ) {
    throw new TypeError("Credential creation result is invalid.");
  }
  const metadata = result.credential;
  if (
    typeof metadata !== "object"
    || metadata === null
    || Array.isArray(metadata)
  ) {
    throw new TypeError("Credential creation result is invalid.");
  }
  return createOneTimeSecretIssuance({
    resource: metadata as Readonly<Record<string, JsonCompatibleValue>>,
    secret: result.secret as string | null,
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

async function appendIssuanceAudit(
  audit: AuditStore,
  context: TrustedOrganizationContext,
  input: Readonly<{
    action: string;
    operationId: "apiCredential.create" | "applicationPassword.create";
    targetId: string;
    targetType: "API_CREDENTIAL" | "APPLICATION_PASSWORD";
  }>,
) {
  await audit.append(context, createAuditAppendInput({
    auditEntryId: randomUUID(),
    action: input.action,
    target: { type: input.targetType, id: input.targetId },
    changeSummary: { operationId: input.operationId },
  }));
}

export function createCredentialOperationServices(config: Readonly<{
  audit: AuditStore;
  credentials: CredentialManagementService;
  mutations: OrganizationMutationSupport;
}>) {
  if (
    typeof config !== "object"
    || config === null
    || typeof config.audit?.append !== "function"
    || typeof config.credentials?.createApiCredential !== "function"
    || typeof config.credentials?.listApiCredentials !== "function"
    || typeof config.credentials?.revokeApiCredential !== "function"
    || typeof config.credentials?.createApplicationPassword !== "function"
    || typeof config.credentials?.listApplicationPasswords !== "function"
    || typeof config.credentials?.revokeApplicationPassword !== "function"
    || typeof config.mutations?.execute !== "function"
  ) {
    throw new TypeError("Credential operation service configuration is invalid.");
  }

  return Object.freeze({
    apiCredential: Object.freeze({
      async list(
        context: TrustedOrganizationContext,
      ): Promise<ApplicationResult> {
        const owner = actor(context);
        return operationResult(
          "VALUE",
          await config.credentials.listApiCredentials(owner),
        );
      },

      async create(
        context: TrustedOrganizationContext,
        suppliedInput: unknown,
      ) {
        const owner = actor(context);
        const input = body(suppliedInput);
        rejectIssuanceIdempotencyKey(input);
        const result = issuance(await config.credentials.createApiCredential({
          ...owner,
          label: input.label as string,
          scopes: input.scopes as readonly string[],
          subjectKind: input.subjectKind as
            | "USER"
            | "SERVICE_PRINCIPAL",
          ...(expiry(input.expiresAt) === undefined
            ? {}
            : { expiresAt: expiry(input.expiresAt) }),
        }));
        const credentialId = requireIdentifier(
          result.resource.credentialId,
        );
        await appendIssuanceAudit(config.audit, context, {
          action: "auth.api-credential.created",
          operationId: "apiCredential.create",
          targetId: credentialId,
          targetType: "API_CREDENTIAL",
        });
        return result;
      },

      async revoke(
        context: TrustedOrganizationContext,
        suppliedInput: unknown,
      ): Promise<ApplicationResult> {
        const owner = actor(context);
        const input = body(suppliedInput);
        const credentialId = requireIdentifier(input.credentialId);
        return config.mutations.execute(context, {
          operationId: "apiCredential.revoke",
          idempotencyKey: idempotencyKey(input),
          requestValue: input,
          action: "auth.api-credential.revoked",
          target: { type: "API_CREDENTIAL", id: credentialId },
          category: "EMPTY",
          run: async () => (
            await config.credentials.revokeApiCredential({
              ...owner,
              credentialId,
            })
              ? null
              : notFound()
          ),
        });
      },
    }),

    applicationPassword: Object.freeze({
      async list(
        context: TrustedOrganizationContext,
      ): Promise<ApplicationResult> {
        const owner = actor(context);
        return operationResult(
          "VALUE",
          await config.credentials.listApplicationPasswords(owner),
        );
      },

      async create(
        context: TrustedOrganizationContext,
        suppliedInput: unknown,
      ) {
        const owner = actor(context);
        const input = body(suppliedInput);
        rejectIssuanceIdempotencyKey(input);
        const result = issuance(
          await config.credentials.createApplicationPassword({
            ...owner,
            label: input.label as string,
            ...(expiry(input.expiresAt) === undefined
              ? {}
              : { expiresAt: expiry(input.expiresAt) }),
          }),
        );
        const applicationPasswordId = requireIdentifier(
          result.resource.applicationPasswordId,
        );
        await appendIssuanceAudit(config.audit, context, {
          action: "auth.application-password.created",
          operationId: "applicationPassword.create",
          targetId: applicationPasswordId,
          targetType: "APPLICATION_PASSWORD",
        });
        return result;
      },

      async revoke(
        context: TrustedOrganizationContext,
        suppliedInput: unknown,
      ): Promise<ApplicationResult> {
        const owner = actor(context);
        const input = body(suppliedInput);
        const applicationPasswordId = requireIdentifier(
          input.applicationPasswordId,
        );
        return config.mutations.execute(context, {
          operationId: "applicationPassword.revoke",
          idempotencyKey: idempotencyKey(input),
          requestValue: input,
          action: "auth.application-password.revoked",
          target: {
            type: "APPLICATION_PASSWORD",
            id: applicationPasswordId,
          },
          category: "EMPTY",
          run: async () => (
            await config.credentials.revokeApplicationPassword({
              ...owner,
              applicationPasswordId,
            })
              ? null
              : notFound()
          ),
        });
      },
    }),
  });
}
