import {
  requireCreatedOperationScope,
  requireIdentifier,
  type ApplicationResult,
  type PublicCursorQuery,
  type SystemOperationScope,
} from "@reserbase/core";

import type { SystemAuditService } from "../audit/system-audit-service.js";
import {
  operationResult,
} from "./operation-service-support.js";
import type { PublicMutationExecutor } from "./public-mutation-executor.js";

export type IdentityManagement = Readonly<{
  listUsers(): Promise<unknown>;
  createUser(input: Readonly<{ principalId: string }>): Promise<unknown>;
  listSessions(): Promise<unknown>;
  revokeSession(input: Readonly<{ sessionId: string }>): Promise<void>;
  readMultiFactor(input: Readonly<{ principalId: string }>): Promise<unknown>;
  resetMultiFactor(input: Readonly<{ principalId: string }>): Promise<void>;
}>;

function systemScope(value: SystemOperationScope) {
  const scope = requireCreatedOperationScope(value);
  if (scope.kind !== "SYSTEM") {
    throw new TypeError("Identity administration requires a system scope.");
  }
  return scope;
}

function command(value: unknown, identifierName: string) {
  if (
    typeof value !== "object"
    || value === null
    || Array.isArray(value)
  ) {
    throw new TypeError("Identity administration command is invalid.");
  }
  const record = value as Readonly<Record<string, unknown>>;
  if (
    record.idempotencyKey !== undefined
    && typeof record.idempotencyKey !== "string"
  ) {
    throw new TypeError("Identity idempotency key is invalid.");
  }
  return Object.freeze({
    id: requireIdentifier(record[identifierName]),
    idempotencyKey: record.idempotencyKey as string | undefined,
  });
}

export function createIdentityOperationServices(config: Readonly<{
  audit: SystemAuditService;
  identity: IdentityManagement;
  mutationExecutor: PublicMutationExecutor;
}>) {
  if (
    typeof config !== "object"
    || config === null
    || typeof config.audit?.append !== "function"
    || typeof config.identity?.listUsers !== "function"
    || typeof config.identity?.createUser !== "function"
    || typeof config.identity?.listSessions !== "function"
    || typeof config.identity?.revokeSession !== "function"
    || typeof config.identity?.readMultiFactor !== "function"
    || typeof config.identity?.resetMultiFactor !== "function"
    || typeof config.mutationExecutor?.execute !== "function"
  ) {
    throw new TypeError("Identity operation service configuration is invalid.");
  }

  return Object.freeze({
    user: Object.freeze({
      async list(
        suppliedScope: SystemOperationScope,
        _query: PublicCursorQuery,
      ): Promise<ApplicationResult> {
        systemScope(suppliedScope);
        return operationResult("VALUE", Object.freeze({
          items: await config.identity.listUsers(),
          nextCursor: null,
        }));
      },

      async create(
        suppliedScope: SystemOperationScope,
        suppliedInput: unknown,
      ): Promise<ApplicationResult> {
        const scope = systemScope(suppliedScope);
        const input = command(suppliedInput, "principalId");
        return config.mutationExecutor.execute(scope, {
          operationId: "user.create",
          idempotencyKey: input.idempotencyKey,
          requestValue: { principalId: input.id },
          run: async () => {
            const user = await config.identity.createUser({
              principalId: input.id,
            });
            await config.audit.append(scope, {
              action: "auth.user.created",
              target: { type: "principal", id: input.id },
              changeSummary: { operationId: "user.create" },
            });
            return { category: "CREATED", payload: user };
          },
        });
      },
    }),

    authSession: Object.freeze({
      async list(
        suppliedScope: SystemOperationScope,
        _query: PublicCursorQuery,
      ): Promise<ApplicationResult> {
        systemScope(suppliedScope);
        return operationResult("VALUE", Object.freeze({
          items: await config.identity.listSessions(),
          nextCursor: null,
        }));
      },

      async revoke(
        suppliedScope: SystemOperationScope,
        suppliedInput: unknown,
      ): Promise<ApplicationResult> {
        const scope = systemScope(suppliedScope);
        const input = command(suppliedInput, "sessionId");
        return config.mutationExecutor.execute(scope, {
          operationId: "authSession.revoke",
          idempotencyKey: input.idempotencyKey,
          requestValue: { sessionId: input.id },
          run: async () => {
            await config.identity.revokeSession({ sessionId: input.id });
            await config.audit.append(scope, {
              action: "auth.session.revoked",
              target: { type: "auth-session", id: input.id },
              changeSummary: { operationId: "authSession.revoke" },
            });
            return { category: "EMPTY", payload: null };
          },
        });
      },
    }),

    multiFactor: Object.freeze({
      async read(
        suppliedScope: SystemOperationScope,
        principalId: string,
      ): Promise<ApplicationResult> {
        systemScope(suppliedScope);
        return operationResult(
          "VALUE",
          await config.identity.readMultiFactor({
            principalId: requireIdentifier(principalId),
          }),
        );
      },

      async reset(
        suppliedScope: SystemOperationScope,
        suppliedInput: unknown,
      ): Promise<ApplicationResult> {
        const scope = systemScope(suppliedScope);
        const input = command(suppliedInput, "principalId");
        return config.mutationExecutor.execute(scope, {
          operationId: "multiFactor.reset",
          idempotencyKey: input.idempotencyKey,
          requestValue: { principalId: input.id },
          run: async () => {
            await config.identity.resetMultiFactor({
              principalId: input.id,
            });
            await config.audit.append(scope, {
              action: "auth.mfa.reset",
              target: { type: "principal", id: input.id },
              changeSummary: { operationId: "multiFactor.reset" },
            });
            return { category: "EMPTY", payload: null };
          },
        });
      },
    }),
  });
}

export type IdentityOperationServices = ReturnType<
  typeof createIdentityOperationServices
>;
