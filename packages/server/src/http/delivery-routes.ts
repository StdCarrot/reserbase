import type {
  CoreRouteDefinition,
  CoreRouteMethod,
  CoreRouteAdapter,
} from "./core-routes.js";
import type { CoreOperationId } from "../operations/core-operation-catalog.js";

type DeliveryOperationId =
  | "notificationTemplate.list"
  | "notificationTemplate.read"
  | "notificationTemplate.put"
  | "notificationTemplate.disable"
  | "providerState.list"
  | "deadLetter.list"
  | "deadLetter.read"
  | "deadLetter.replay";

function route(input: Readonly<{
  operationId: DeliveryOperationId;
  method: CoreRouteMethod;
  path: string;
  adapter: CoreRouteAdapter;
  bodyKeys?: readonly string[];
  bodyRequired?: boolean;
  queryKeys?: readonly string[];
  numericQueryKeys?: readonly string[];
  identifierParameter?: string;
}>): CoreRouteDefinition {
  return Object.freeze({
    operationId: input.operationId as CoreOperationId,
    method: input.method,
    path: input.path,
    adapter: input.adapter,
    bodyKeys: Object.freeze([...(input.bodyKeys ?? [])]),
    bodyRequired: input.bodyRequired ?? false,
    queryKeys: Object.freeze([...(input.queryKeys ?? [])]),
    numericQueryKeys: Object.freeze([...(input.numericQueryKeys ?? [])]),
    ...(input.identifierParameter === undefined
      ? {}
      : { identifierParameter: input.identifierParameter }),
  });
}

const cursor = (operationId: DeliveryOperationId, path: string) => route({
  operationId,
  method: "GET",
  path,
  adapter: "CURSOR",
  queryKeys: ["cursor", "limit"],
  numericQueryKeys: ["limit"],
});

const read = (
  operationId: DeliveryOperationId,
  path: string,
  identifierParameter: string,
) => route({
  operationId,
  method: "GET",
  path,
  adapter: "IDENTIFIER",
  identifierParameter,
});

export const DELIVERY_ROUTES: readonly CoreRouteDefinition[] = Object.freeze([
  cursor("notificationTemplate.list", "/notification-templates"),
  read(
    "notificationTemplate.read",
    "/notification-templates/:templateId",
    "templateId",
  ),
  route({
    operationId: "notificationTemplate.put",
    method: "PUT",
    path: "/notification-templates/:templateId",
    adapter: "DIRECT",
    identifierParameter: "templateId",
    bodyRequired: true,
    bodyKeys: [
      "eventType",
      "locale",
      "revision",
      "lifecycleState",
      "subject",
      "text",
      "html",
    ],
  }),
  route({
    operationId: "notificationTemplate.disable",
    method: "DELETE",
    path: "/notification-templates/:templateId",
    adapter: "DIRECT",
    identifierParameter: "templateId",
  }),
  cursor("providerState.list", "/provider-state"),
  cursor("deadLetter.list", "/dead-letters"),
  read("deadLetter.read", "/dead-letters/:eventId", "eventId"),
  route({
    operationId: "deadLetter.replay",
    method: "POST",
    path: "/dead-letters/:eventId/replay",
    adapter: "DIRECT",
    identifierParameter: "eventId",
  }),
]);
