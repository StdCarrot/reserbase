import {
  createPublicCursorQuery,
  createPublicPage,
  requireCreatedOperationScope,
  requireIdentifier,
  type ApplicationResult,
  type PublicCursorQuery,
  type PublicPage,
  type SystemOperationScope,
} from "@reserbase/core";

import type { SystemAuditService } from "../audit/system-audit-service.js";
import {
  operationResult,
} from "./operation-service-support.js";
import type { PublicMutationExecutor } from "./public-mutation-executor.js";

export type IdentityManagement = Readonly<{
  listUserPage?(query: PublicCursorQuery): Promise<PublicPage<unknown>>;
  /** Legacy adapters may supply an array. Prefer bounded database paging. */
  listUsers?(): Promise<unknown>;
  createUser(input: Readonly<{ principalId: string }>): Promise<unknown>;
  listSessionPage?(query: PublicCursorQuery): Promise<PublicPage<unknown>>;
  /** Legacy adapters may supply an array. Prefer bounded database paging. */
  listSessions?(): Promise<unknown>;
  revokeSession(input: Readonly<{ sessionId: string }>): Promise<void>;
  readMultiFactor(input: Readonly<{ principalId: string }>): Promise<unknown>;
  resetMultiFactor(input: Readonly<{ principalId: string }>): Promise<void>;
}>;

const legacyCursorPrefix = "identity:";

function legacyPage(value: unknown, query: PublicCursorQuery, field: "principalId" | "sessionId") {
  if (!Array.isArray(value)) throw new TypeError("Identity adapter must return a list.");
  const prefix = `${legacyCursorPrefix}${field}:`;
  let position: string | undefined;
  if (query.cursor !== null) {
    const decoded = Buffer.from(query.cursor, "base64url").toString("utf8");
    if (!decoded.startsWith(prefix) || Buffer.from(decoded, "utf8").toString("base64url") !== query.cursor) {
      throw new TypeError("Identity page cursor is invalid.");
    }
    position = requireIdentifier(decoded.slice(prefix.length));
  }
  const rows = value.map((item: unknown) => {
    const descriptor = typeof item === "object" && item !== null
      ? Object.getOwnPropertyDescriptor(item, field)
      : undefined;
    const id = requireIdentifier(descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined);
    return { id, item };
  }).filter(({ id }) => position === undefined || id > position);
  rows.sort((left, right) => left.id === right.id ? 0 : left.id < right.id ? -1 : 1);
  const items = rows.slice(0, query.limit);
  return createPublicPage({
    items: items.map(({ item }) => item),
    nextCursor: rows.length > query.limit
      ? Buffer.from(`${prefix}${items.at(-1)!.id}`, "utf8").toString("base64url")
      : null,
  });
}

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
    || (typeof config.identity?.listUserPage !== "function" && typeof config.identity?.listUsers !== "function")
    || typeof config.identity?.createUser !== "function"
    || (typeof config.identity?.listSessionPage !== "function" && typeof config.identity?.listSessions !== "function")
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
        query: PublicCursorQuery,
      ): Promise<ApplicationResult> {
        systemScope(suppliedScope);
        const paging = createPublicCursorQuery(query);
        const result = typeof config.identity.listUserPage === "function"
          ? createPublicPage(await config.identity.listUserPage(paging))
          : legacyPage(await config.identity.listUsers!(), paging, "principalId");
        if (result.items.length > paging.limit) throw new TypeError("Identity adapter exceeded the page limit.");
        return operationResult("VALUE", result);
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
        query: PublicCursorQuery,
      ): Promise<ApplicationResult> {
        systemScope(suppliedScope);
        const paging = createPublicCursorQuery(query);
        const result = typeof config.identity.listSessionPage === "function"
          ? createPublicPage(await config.identity.listSessionPage(paging))
          : legacyPage(await config.identity.listSessions!(), paging, "sessionId");
        if (result.items.length > paging.limit) throw new TypeError("Identity adapter exceeded the page limit.");
        return operationResult("VALUE", result);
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
