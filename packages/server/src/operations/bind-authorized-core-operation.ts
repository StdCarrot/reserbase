import { createApplicationResult, requireOrganizationContext } from "@reserbase/core";

import type { PublicAuthorizationService } from "../authorization/authorization-service.js";
import { CORE_ROUTES, coreBoundAuthorizationTarget } from "../http/core-routes.js";
import { CORE_OPERATION_CATALOG, type CoreOperationId } from "./core-operation-catalog.js";
import type {
  AuthorizedPublicOperationHandler,
  PublicOperationHandler,
  PublicOperationResult,
} from "./core-operation-services.js";
import { isOneTimeSecretIssuance } from "./one-time-secret-result.js";
import { associateOrganizationScope } from "./operation-service-support.js";

const definitions = new Map(CORE_OPERATION_CATALOG.map((definition) => (
  [definition.operationId, definition]
)));
const routes = new Map(CORE_ROUTES.map((route) => [route.operationId, route]));

export function bindAuthorizedCoreOperation<Result extends PublicOperationResult>(
  authorization: PublicAuthorizationService,
  operationId: CoreOperationId,
  handler: PublicOperationHandler<Result>,
): AuthorizedPublicOperationHandler<Result> {
  const definition = definitions.get(operationId);
  if (definition === undefined) {
    throw new TypeError(`Core operation ${operationId} is not defined.`);
  }
  const invoke = handler as (
    context: unknown,
    ...arguments_: readonly unknown[]
  ) => Promise<Result>;
  return async (invocation) => {
    if (
      typeof invocation !== "object"
      || invocation === null
      || (
        invocation.arguments !== undefined
        && !Array.isArray(invocation.arguments)
      )
    ) {
      throw new TypeError("Public operation invocation is invalid.");
    }
    const arguments_ = Object.freeze([...(invocation.arguments ?? [])]);
    const route = routes.get(operationId);
    const target = route === undefined ? invocation.target
      : coreBoundAuthorizationTarget(route, invocation.context, invocation.target, arguments_);
    const scope = await authorization.authorize(
      invocation.context,
      definition,
      target,
    );
    const serviceContext = scope.kind === "SYSTEM" || operationId === "audit.list" || operationId === "audit.read"
      ? scope
      : associateOrganizationScope(requireOrganizationContext(invocation.context), scope);
    const result = await invoke(serviceContext, ...arguments_);
    if (definition.resultPolicy === "ONE_TIME_SECRET") {
      if (!isOneTimeSecretIssuance(result)) {
        throw new TypeError(
          `${operationId} must return its ONE_TIME_SECRET result policy.`,
        );
      }
      return result;
    }
    if (isOneTimeSecretIssuance(result)) {
      throw new TypeError(
        `${operationId} must return its APPLICATION result policy.`,
      );
    }
    return createApplicationResult(result) as Result;
  };
}
