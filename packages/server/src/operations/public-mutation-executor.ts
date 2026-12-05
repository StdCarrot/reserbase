import {
  StableError,
  createApplicationResult,
  requireCreatedOperationScope,
  restoreStoredIdempotencyFailure,
  type ApplicationResult,
  type ApplicationResultInput,
  type OperationScope,
} from "@reserbase/core";

import type { IdempotencyService } from "../idempotency/idempotency-service.js";
import {
  CORE_OPERATION_CATALOG,
  createPublicOperationDefinition,
  type PublicOperationDefinition,
} from "./core-operation-catalog.js";

export interface PublicMutationExecution {
  readonly operationId: string;
  readonly definition?: PublicOperationDefinition;
  readonly idempotencyKey: string | undefined;
  readonly requestValue: unknown;
  readonly terminalErrorCodes?: readonly string[];
  readonly beforeRun?: () => Promise<void>;
  readonly run: () => Promise<ApplicationResultInput>;
}

export interface PublicMutationExecutor {
  execute(
    scope: OperationScope,
    execution: PublicMutationExecution,
  ): Promise<ApplicationResult>;
}

const storedTerminalFailures = new WeakSet<StableError>();

export async function runPublicMutationTransaction<Manager, Value>(
  transaction: <Result>(run: (manager: Manager) => Promise<Result>) => Promise<Result>,
  run: (manager: Manager) => Promise<Value>,
): Promise<Value> {
  const outcome = await transaction(async (manager) => {
    try {
      return { kind: "SUCCESS", value: await run(manager) } as const;
    } catch (error) {
      if (!(error instanceof StableError) || !storedTerminalFailures.delete(error)) throw error;
      // The executor stored a declared no-mutation failure. Commit its replay receipt.
      return { kind: "TERMINAL_FAILURE", error } as const;
    }
  });
  if (outcome.kind === "TERMINAL_FAILURE") throw outcome.error;
  return outcome.value;
}

function requireMutation(
  operationId: string,
  suppliedDefinition: PublicOperationDefinition | undefined,
): PublicOperationDefinition {
  const definition = suppliedDefinition === undefined
    ? CORE_OPERATION_CATALOG.find((candidate) => (
        candidate.operationId === operationId
      ))
    : createPublicOperationDefinition(suppliedDefinition);
  if (
    definition === undefined
    || definition.operationId !== operationId
    || !definition.mutation
    || definition.resultPolicy !== "APPLICATION"
  ) {
    throw new TypeError(`${operationId} is not an ordinary public mutation.`);
  }
  return definition;
}

function optionalKey(
  definition: PublicOperationDefinition,
  value: string | undefined,
): string | undefined {
  if (value === undefined) {
    if (definition.idempotencyRequired) {
      throw new TypeError(`${definition.operationId} requires an idempotency key.`);
    }
    return undefined;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${definition.operationId} idempotency key is invalid.`);
  }
  return value;
}

function terminalErrorCodes(
  definition: PublicOperationDefinition,
  values: readonly string[] | undefined,
): ReadonlySet<string> {
  if (values === undefined) return new Set();
  if (
    !Array.isArray(values)
    || values.length > 16
    || values.some((value) => (
      typeof value !== "string"
      || !definition.errorCodes.includes(value)
    ))
    || new Set(values).size !== values.length
  ) {
    throw new TypeError(
      `${definition.operationId} terminal error codes are invalid.`,
    );
  }
  return new Set(values);
}

export function createPublicMutationExecutor(
  config: Readonly<{ idempotency: IdempotencyService }>,
): PublicMutationExecutor {
  if (
    typeof config !== "object"
    || config === null
    || typeof config.idempotency !== "object"
    || config.idempotency === null
    || typeof config.idempotency.claim !== "function"
    || typeof config.idempotency.complete !== "function"
    || typeof config.idempotency.fail !== "function"
  ) {
    throw new TypeError("Public mutation executor configuration is invalid.");
  }
  const idempotency = config.idempotency;

  return Object.freeze<PublicMutationExecutor>({
    async execute(suppliedScope, execution) {
      const scope = requireCreatedOperationScope(suppliedScope);
      const definition = requireMutation(
        execution.operationId,
        execution.definition,
      );
      const key = optionalKey(definition, execution.idempotencyKey);
      const terminalErrors = terminalErrorCodes(
        definition,
        execution.terminalErrorCodes,
      );
      if (key === undefined) {
        await execution.beforeRun?.();
        return createApplicationResult(await execution.run());
      }
      const claim = await idempotency.claim(scope, {
        operationId: execution.operationId,
        key,
        requestValue: execution.requestValue,
      });
      if (claim.state === "REPLAY") {
        return claim.outcome;
      }
      try {
        await execution.beforeRun?.();
      } catch (error) {
        await idempotency.abandon?.(scope, claim.claimId);
        throw error;
      }
      let resultInput: ApplicationResultInput;
      try {
        resultInput = await execution.run();
      } catch (error) {
        if (
          !(error instanceof StableError)
          || !terminalErrors.has(error.code)
        ) throw error;
        const failure = await idempotency.fail(scope, claim.claimId, error);
        const restored = restoreStoredIdempotencyFailure(failure);
        storedTerminalFailures.add(restored);
        throw restored;
      }
      const result = createApplicationResult(resultInput);
      return idempotency.complete(scope, claim.claimId, result);
    },
  });
}
