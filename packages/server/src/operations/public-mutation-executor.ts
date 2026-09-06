import {
  createApplicationResult,
  requireCreatedOperationScope,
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
  readonly run: () => Promise<ApplicationResultInput>;
}

export interface PublicMutationExecutor {
  execute(
    scope: OperationScope,
    execution: PublicMutationExecution,
  ): Promise<ApplicationResult>;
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
  ) {
    throw new TypeError(`${operationId} is not a public mutation.`);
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
      if (key === undefined) {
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
      const result = createApplicationResult(await execution.run());
      return idempotency.complete(scope, claim.claimId, result);
    },
  });
}
