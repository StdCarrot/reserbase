import {
  createPolicyOwnerReference,
  createPublicCursorQuery,
  createSchedule,
  createScheduleOwnerReference,
  type CreateScheduleInput,
  requireIdentifier,
  requireLocalDate,
  requireTimeZone,
  type ReserbaseRequestContext,
} from "@reserbase/core";

import type { PublicAuthorizationTarget } from "../authorization/authorization-service.js";
import {
  CORE_OPERATION_CATALOG,
  type CoreOperationId,
} from "../operations/core-operation-catalog.js";
import {
  createPublicBookingApproveCommand,
  createPublicBookingAssignCommand,
  createPublicBookingCancelCommand,
  createPublicBookingCompleteCommand,
  createPublicBookingCreateCommand,
  createPublicBookingNoShowCommand,
  createPublicBookingPartySizeCommand,
  createPublicBookingReassignCommand,
  createPublicBookingRejectCommand,
  createPublicBookingRescheduleCommand,
} from "../operations/commands/booking-command.js";
import {
  createPublicBookingSeriesCreateCommand,
  createPublicBookingSeriesForwardSplitCommand,
  createPublicBookingSeriesOccurrenceEditCommand,
  createPublicBookingSeriesWholeEditCommand,
} from "../operations/commands/booking-series-command.js";
import { DELIVERY_ROUTES } from "./delivery-routes.js";

export type CoreRouteMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type CoreRouteAdapter =
  | "NO_ARGUMENTS"
  | "CURSOR"
  | "IDENTIFIER"
  | "DIRECT"
  | "CATALOG_CREATE"
  | "CATALOG_UPDATE"
  | "CATALOG_DEACTIVATE"
  | "POLICY_READ"
  | "POLICY_PUT"
  | "POLICY_REMOVE"
  | "SCHEDULE_READ"
  | "SCHEDULE_REPLACE"
  | "AVAILABILITY"
  | "BOOKING_CREATE"
  | "BOOKING_APPROVE"
  | "BOOKING_REJECT"
  | "BOOKING_ASSIGN"
  | "BOOKING_REASSIGN"
  | "BOOKING_RESCHEDULE"
  | "BOOKING_PARTY_SIZE"
  | "BOOKING_CANCEL"
  | "BOOKING_COMPLETE"
  | "BOOKING_NO_SHOW"
  | "SERIES_CREATE"
  | "SERIES_OCCURRENCE"
  | "SERIES_FORWARD"
  | "SERIES_WHOLE";

export interface CoreRouteDefinition {
  readonly operationId: CoreOperationId;
  readonly method: CoreRouteMethod;
  readonly path: string;
  readonly bodyKeys: readonly string[];
  readonly optionalBodyKeys?: readonly string[];
  readonly bodyRequired: boolean;
  readonly queryKeys: readonly string[];
  readonly requiredQueryKeys?: readonly string[];
  readonly numericQueryKeys: readonly string[];
  readonly adapter: CoreRouteAdapter;
  readonly identifierParameter?: string;
}

type RouteInput = Readonly<{
  operationId: CoreOperationId;
  method: CoreRouteMethod;
  path: string;
  adapter: CoreRouteAdapter;
  bodyKeys?: readonly string[];
  optionalBodyKeys?: readonly string[];
  bodyRequired?: boolean;
  queryKeys?: readonly string[];
  requiredQueryKeys?: readonly string[];
  numericQueryKeys?: readonly string[];
  identifierParameter?: string;
}>;

function route(input: RouteInput): CoreRouteDefinition {
  return Object.freeze({
    operationId: input.operationId,
    method: input.method,
    path: input.path,
    adapter: input.adapter,
    bodyKeys: Object.freeze([...(input.bodyKeys ?? [])]),
    ...(input.optionalBodyKeys === undefined ? {} : {
      optionalBodyKeys: Object.freeze([...input.optionalBodyKeys]),
    }),
    bodyRequired: input.bodyRequired ?? false,
    queryKeys: Object.freeze([...(input.queryKeys ?? [])]),
    ...(input.requiredQueryKeys === undefined ? {} : {
      requiredQueryKeys: Object.freeze([...input.requiredQueryKeys]),
    }),
    numericQueryKeys: Object.freeze([...(input.numericQueryKeys ?? [])]),
    ...(input.identifierParameter === undefined
      ? {}
      : { identifierParameter: input.identifierParameter }),
  });
}

const listQuery = ["cursor", "limit", "serviceOfferingId"] as const;
const cursorRoute = (
  operationId: CoreOperationId,
  path: string,
) => route({
  operationId,
  method: "GET",
  path,
  adapter: "CURSOR",
  queryKeys: listQuery,
  numericQueryKeys: ["limit"],
});
const readRoute = (
  operationId: CoreOperationId,
  path: string,
  identifierParameter: string,
) => route({
  operationId,
  method: "GET",
  path,
  adapter: "IDENTIFIER",
  identifierParameter,
  queryKeys: ["serviceOfferingId"],
});
const directRoute = (
  operationId: CoreOperationId,
  method: CoreRouteMethod,
  path: string,
  bodyKeys: readonly string[],
  identifierParameter?: string,
  optionalBodyKeys?: readonly string[],
) => route({
  operationId,
  method,
  path,
  adapter: "DIRECT",
  bodyKeys,
  bodyRequired: bodyKeys.length > 0,
  ...(identifierParameter === undefined ? {} : { identifierParameter }),
  ...(optionalBodyKeys === undefined ? {} : { optionalBodyKeys }),
});

const catalogRoutes = (
  family: "resource" | "resourcePool" | "service" | "serviceOffering",
  path: string,
  identifierParameter: string,
  createKeys: readonly string[],
  updateKeys: readonly string[],
) => [
  cursorRoute(`${family}.list`, path),
  readRoute(`${family}.read`, `${path}/:${identifierParameter}`, identifierParameter),
  route({
    operationId: `${family}.create`, method: "POST", path,
    adapter: "CATALOG_CREATE", bodyKeys: createKeys, bodyRequired: true,
  }),
  route({
    operationId: `${family}.update`, method: "PATCH",
    path: `${path}/:${identifierParameter}`, adapter: "CATALOG_UPDATE",
    identifierParameter, bodyKeys: updateKeys, bodyRequired: true,
  }),
  route({
    operationId: `${family}.deactivate`, method: "DELETE",
    path: `${path}/:${identifierParameter}`, adapter: "CATALOG_DEACTIVATE",
    identifierParameter,
  }),
] as const;

const definitions = [
  cursorRoute("systemOrganization.list", "/system/organizations"),
  readRoute(
    "systemOrganization.read",
    "/system/organizations/:organizationId",
    "organizationId",
  ),
  directRoute(
    "systemOrganization.create",
    "POST",
    "/system/organizations",
    ["organizationId", "displayName", "state"],
  ),
  directRoute(
    "systemOrganization.update",
    "PATCH",
    "/system/organizations/:organizationId",
    ["displayName"],
    "organizationId",
  ),
  directRoute(
    "systemOrganization.deactivate",
    "DELETE",
    "/system/organizations/:organizationId",
    [],
    "organizationId",
  ),
  route({
    operationId: "organization.read", method: "GET", path: "/organization",
    adapter: "NO_ARGUMENTS",
  }),
  directRoute("organization.update", "PATCH", "/organization", ["displayName"]),
  cursorRoute("scope.list", "/scopes"),
  readRoute("scope.read", "/scopes/:scopeNodeId", "scopeNodeId"),
  directRoute("scope.create", "POST", "/scopes", [
    "scopeNodeId", "kind", "displayName", "state", "parentScopeNodeId",
  ]),
  directRoute("scope.update", "PATCH", "/scopes/:scopeNodeId", [
    "displayName", "state",
  ], "scopeNodeId", ["displayName", "state"]),
  directRoute("scope.move", "POST", "/scopes/:scopeNodeId/move", [
    "newParentScopeNodeId",
  ], "scopeNodeId"),
  directRoute(
    "scope.deactivate",
    "DELETE",
    "/scopes/:scopeNodeId",
    [],
    "scopeNodeId",
  ),
  cursorRoute("membership.list", "/memberships"),
  readRoute("membership.read", "/memberships/:membershipId", "membershipId"),
  directRoute("membership.create", "POST", "/memberships", [
    "membershipId", "principalId", "roles", "assignedScopeNodeIds",
    "permissionIds", "state",
  ]),
  directRoute("membership.update", "PATCH", "/memberships/:membershipId", [
    "roles", "assignedScopeNodeIds", "permissionIds",
  ], "membershipId"),
  directRoute(
    "membership.deactivate",
    "DELETE",
    "/memberships/:membershipId",
    [],
    "membershipId",
  ),
  ...catalogRoutes("resource", "/resources", "resourceId", [
    "resourceId", "primaryScopeNodeId", "additionalScopeNodeIds", "displayName",
    "capacity", "ownership", "state",
  ], [
    "primaryScopeNodeId", "additionalScopeNodeIds", "displayName", "capacity",
    "ownership",
  ]),
  ...catalogRoutes("resourcePool", "/resource-pools", "resourcePoolId", [
    "resourcePoolId", "displayName", "resourceIds", "state",
  ], ["displayName", "resourceIds"]),
  ...catalogRoutes("service", "/services", "serviceId", [
    "serviceId", "displayName", "state",
  ], ["displayName"]),
  ...catalogRoutes(
    "serviceOffering",
    "/service-offerings",
    "serviceOfferingId",
    [
      "serviceOfferingId", "serviceId", "scopeNodeId", "displayName",
      "inventoryMode", "ownership", "visibility", "priceDefinition", "state",
    ],
    [
      "serviceId", "scopeNodeId", "displayName", "inventoryMode", "ownership",
      "visibility", "priceDefinition",
    ],
  ),
  route({
    operationId: "policy.readResolved", method: "GET", path: "/policies/resolved",
    adapter: "POLICY_READ",
    queryKeys: ["policyKey", "scopeNodeId", "localOwnerKind", "localOwnerId", "serviceOfferingId"],
  }),
  route({
    operationId: "policy.putOverride", method: "PUT", path: "/policies/override",
    adapter: "POLICY_PUT", bodyRequired: true,
    bodyKeys: ["ownerKind", "ownerId", "policyKey", "value"],
  }),
  route({
    operationId: "policy.removeOverride", method: "POST",
    path: "/policies/override/remove", adapter: "POLICY_REMOVE", bodyRequired: true,
    bodyKeys: ["ownerKind", "ownerId", "policyKey"],
  }),
  route({
    operationId: "schedule.read", method: "GET",
    path: "/schedules/:ownerKind/:ownerId", adapter: "SCHEDULE_READ",
  }),
  route({
    operationId: "schedule.replace", method: "PUT",
    path: "/schedules/:ownerKind/:ownerId", adapter: "SCHEDULE_REPLACE",
    bodyRequired: true, bodyKeys: ["schedule"],
  }),
  route({
    operationId: "availability.read", method: "GET", path: "/availability",
    adapter: "AVAILABILITY",
    queryKeys: [
      "serviceOfferingId", "startLocalDate", "endLocalDate", "durationMinutes",
      "displayTimeZone",
    ],
    requiredQueryKeys: ["serviceOfferingId", "startLocalDate", "endLocalDate", "durationMinutes"],
    numericQueryKeys: ["durationMinutes"],
  }),
  cursorRoute("occurrence.list", "/occurrences"),
  readRoute("occurrence.read", "/occurrences/:occurrenceId", "occurrenceId"),
  directRoute("occurrence.create", "POST", "/occurrences", [
    "occurrenceId", "serviceOfferingId", "scopeNodeId", "startInstant",
    "endInstant", "timeZone", "capacityState", "capacity",
  ]),
  directRoute("occurrence.update", "PATCH", "/occurrences/:occurrenceId", [
    "serviceOfferingId", "scopeNodeId", "startInstant", "endInstant", "timeZone",
    "capacityState", "capacity",
  ], "occurrenceId"),
  directRoute(
    "occurrence.deactivate",
    "DELETE",
    "/occurrences/:occurrenceId",
    [],
    "occurrenceId",
  ),
  cursorRoute("booking.list", "/bookings"),
  readRoute("booking.read", "/bookings/:bookingId", "bookingId"),
  route({
    operationId: "booking.create", method: "POST", path: "/bookings",
    adapter: "BOOKING_CREATE", bodyRequired: true,
    bodyKeys: [
      "serviceOfferingId", "requestedTime", "partySize", "participantIds",
      "resourceSelections", "extensionData",
    ],
    optionalBodyKeys: ["extensionData"],
  }),
  directRoute("booking.confirmHold", "POST", "/bookings/:bookingId/confirm-hold", [], "bookingId"),
  route({
    operationId: "booking.approve", method: "POST", path: "/bookings/:bookingId/approve",
    identifierParameter: "bookingId",
    adapter: "BOOKING_APPROVE", bodyRequired: true,
    bodyKeys: ["requirementId", "resourceSelections"],
  }),
  route({
    operationId: "booking.reject", method: "POST", path: "/bookings/:bookingId/reject",
    identifierParameter: "bookingId",
    adapter: "BOOKING_REJECT", bodyRequired: true, bodyKeys: ["reason"],
  }),
  route({
    operationId: "booking.assign", method: "POST", path: "/bookings/:bookingId/assign",
    identifierParameter: "bookingId",
    adapter: "BOOKING_ASSIGN", bodyRequired: true,
    bodyKeys: ["requirementId", "resourceSelections"],
  }),
  route({
    operationId: "booking.reassign", method: "POST", path: "/bookings/:bookingId/reassign",
    identifierParameter: "bookingId",
    adapter: "BOOKING_REASSIGN", bodyRequired: true, bodyKeys: ["resourceSelections"],
  }),
  route({
    operationId: "booking.reschedule", method: "POST", path: "/bookings/:bookingId/reschedule",
    identifierParameter: "bookingId",
    adapter: "BOOKING_RESCHEDULE", bodyRequired: true,
    bodyKeys: ["requestedTime", "resourceSelections"],
  }),
  route({
    operationId: "booking.changePartySize", method: "POST",
    identifierParameter: "bookingId",
    path: "/bookings/:bookingId/party-size", adapter: "BOOKING_PARTY_SIZE",
    bodyRequired: true, bodyKeys: ["partySize", "resourceSelections"],
  }),
  route({
    operationId: "booking.cancel", method: "POST", path: "/bookings/:bookingId/cancel",
    identifierParameter: "bookingId",
    adapter: "BOOKING_CANCEL", bodyRequired: true, bodyKeys: ["reason"],
  }),
  route({
    operationId: "booking.complete", method: "POST", path: "/bookings/:bookingId/complete",
    identifierParameter: "bookingId",
    adapter: "BOOKING_COMPLETE",
  }),
  route({
    operationId: "booking.markNoShow", method: "POST", path: "/bookings/:bookingId/no-show",
    identifierParameter: "bookingId",
    adapter: "BOOKING_NO_SHOW",
  }),
  readRoute(
    "bookingSeries.read",
    "/booking-series/:bookingSeriesId",
    "bookingSeriesId",
  ),
  route({
    operationId: "bookingSeries.create", method: "POST", path: "/booking-series",
    adapter: "SERIES_CREATE", bodyRequired: true,
    bodyKeys: [
      "serviceOfferingId", "firstLocalDate", "localStartTime", "durationMinutes",
      "timeZone", "recurrence", "exclusionRecurrenceIds", "occurrenceIds",
      "partySize", "participantIds", "resourceSelections", "extensionData",
    ],
    optionalBodyKeys: ["extensionData"],
  }),
  route({
    operationId: "bookingSeries.editOccurrence", method: "POST",
    identifierParameter: "bookingSeriesId",
    path: "/booking-series/:bookingSeriesId/occurrence", adapter: "SERIES_OCCURRENCE",
    bodyRequired: true,
    bodyKeys: ["selectedRecurrenceId", "replacement", "resourceSelections", "extensionData"],
    optionalBodyKeys: ["extensionData"],
  }),
  route({
    operationId: "bookingSeries.splitForward", method: "POST",
    identifierParameter: "bookingSeriesId",
    path: "/booking-series/:bookingSeriesId/split-forward", adapter: "SERIES_FORWARD",
    bodyRequired: true, bodyKeys: ["selectedRecurrenceId"],
  }),
  route({
    operationId: "bookingSeries.editWhole", method: "POST",
    identifierParameter: "bookingSeriesId",
    path: "/booking-series/:bookingSeriesId/whole", adapter: "SERIES_WHOLE",
    bodyRequired: true, bodyKeys: ["durationMinutes", "resourceSelections", "extensionData"],
    optionalBodyKeys: ["extensionData"],
  }),
  route({
    operationId: "waitlist.join", method: "POST", path: "/waitlist", adapter: "DIRECT",
    bodyRequired: true, bodyKeys: ["target", "quantity", "promotionPolicy"],
    optionalBodyKeys: ["promotionPolicy"],
  }),
  readRoute("waitlist.readOwn", "/waitlist/:waitlistEntryId", "waitlistEntryId"),
  directRoute(
    "waitlist.leave",
    "DELETE",
    "/waitlist/:waitlistEntryId",
    [],
    "waitlistEntryId",
  ),
  directRoute("waitlist.accept", "POST", "/waitlist/:waitlistEntryId/accept", [], "waitlistEntryId"),
  cursorRoute("waitlist.listManaged", "/waitlist/managed"),
  directRoute(
    "waitlist.promote",
    "POST",
    "/waitlist/:waitlistEntryId/promote",
    [],
    "waitlistEntryId",
  ),
  directRoute("webhookSubscription.create", "POST", "/webhook-subscriptions", [
    "subscriptionId", "endpointUrl", "eventTypes",
  ]),
  readRoute(
    "webhookSubscription.read",
    "/webhook-subscriptions/:subscriptionId",
    "subscriptionId",
  ),
  directRoute(
    "webhookSubscription.update",
    "PATCH",
    "/webhook-subscriptions/:subscriptionId",
    ["endpointUrl", "eventTypes"],
    "subscriptionId",
  ),
  directRoute(
    "webhookSubscription.disable",
    "DELETE",
    "/webhook-subscriptions/:subscriptionId",
    [],
    "subscriptionId",
  ),
  directRoute(
    "webhookSubscription.rotate",
    "POST",
    "/webhook-subscriptions/:subscriptionId/rotate",
    ["overlapSeconds"],
    "subscriptionId",
  ),
  directRoute(
    "webhookSubscription.test",
    "POST",
    "/webhook-subscriptions/:subscriptionId/test",
    [],
    "subscriptionId",
  ),
  readRoute(
    "webhookSubscription.inspect",
    "/webhook-subscriptions/:subscriptionId/deliveries",
    "subscriptionId",
  ),
  directRoute(
    "paymentIntent.create",
    "POST",
    "/bookings/:bookingId/payment-intents",
    [],
    "bookingId",
  ),
  directRoute(
    "paymentIntent.cancel",
    "POST",
    "/payment-intents/:paymentIntentId/cancel",
    [],
    "paymentIntentId",
  ),
  directRoute(
    "paymentIntent.reconcile",
    "POST",
    "/payment-intents/:paymentIntentId/reconcile",
    [],
    "paymentIntentId",
  ),
  directRoute(
    "refundIntent.createFull",
    "POST",
    "/payment-intents/:paymentIntentId/refunds/full",
    [],
    "paymentIntentId",
  ),
  directRoute(
    "refundIntent.createPartial",
    "POST",
    "/payment-intents/:paymentIntentId/refunds/partial",
    ["amountMinor"],
    "paymentIntentId",
  ),
  directRoute(
    "refundIntent.reconcile",
    "POST",
    "/refund-intents/:refundIntentId/reconcile",
    [],
    "refundIntentId",
  ),
  ...DELIVERY_ROUTES,
  cursorRoute("audit.list", "/audit"),
  readRoute("audit.read", "/audit/:auditEntryId", "auditEntryId"),
  cursorRoute("user.list", "/system/users"),
  directRoute("user.create", "POST", "/system/users", ["principalId"]),
  cursorRoute("authSession.list", "/system/auth-sessions"),
  directRoute(
    "authSession.revoke",
    "DELETE",
    "/system/auth-sessions/:sessionId",
    [],
    "sessionId",
  ),
  readRoute(
    "multiFactor.read",
    "/system/users/:principalId/multi-factor",
    "principalId",
  ),
  directRoute(
    "multiFactor.reset",
    "DELETE",
    "/system/users/:principalId/multi-factor",
    [],
    "principalId",
  ),
  cursorRoute("oauthClient.list", "/system/oauth-clients"),
  directRoute("oauthClient.create", "POST", "/system/oauth-clients", [
    "clientId", "clientType", "redirectUris", "grantTypes", "scopes",
  ]),
  directRoute(
    "oauthClient.revoke",
    "DELETE",
    "/system/oauth-clients/:clientId",
    [],
    "clientId",
  ),
  cursorRoute("signingKey.list", "/system/signing-keys"),
  directRoute("signingKey.rotate", "POST", "/system/signing-keys/rotate", [
    "overlapSeconds",
  ]),
  directRoute(
    "signingKey.revoke",
    "DELETE",
    "/system/signing-keys/:keyId",
    [],
    "keyId",
  ),
  cursorRoute("externalIdentity.list", "/system/external-identities"),
  directRoute(
    "externalIdentity.link",
    "POST",
    "/system/external-identities",
    ["issuer", "subject", "principalId"],
  ),
  directRoute(
    "externalIdentity.revoke",
    "DELETE",
    "/system/external-identities/:externalIdentityId",
    [],
    "externalIdentityId",
  ),
  route({
    operationId: "apiCredential.list",
    method: "GET",
    path: "/credentials/api",
    adapter: "NO_ARGUMENTS",
  }),
  directRoute("apiCredential.create", "POST", "/credentials/api", [
    "label", "scopes", "subjectKind", "expiresAt",
  ], undefined, ["expiresAt"]),
  directRoute(
    "apiCredential.revoke",
    "DELETE",
    "/credentials/api/:credentialId",
    [],
    "credentialId",
  ),
  route({
    operationId: "applicationPassword.list",
    method: "GET",
    path: "/credentials/caldav",
    adapter: "NO_ARGUMENTS",
  }),
  directRoute(
    "applicationPassword.create",
    "POST",
    "/credentials/caldav",
    ["label", "expiresAt"],
    undefined,
    ["expiresAt"],
  ),
  directRoute(
    "applicationPassword.revoke",
    "DELETE",
    "/credentials/caldav/:applicationPasswordId",
    [],
    "applicationPasswordId",
  ),
] as const;

if (
  definitions.length !== CORE_OPERATION_CATALOG.length
  || definitions.some((definition, index) => (
    definition.operationId !== CORE_OPERATION_CATALOG[index]?.operationId
  ))
) {
  throw new TypeError("Core REST routes do not match the operation catalog.");
}

export const CORE_ROUTES: readonly CoreRouteDefinition[] = Object.freeze([
  ...definitions,
]);

export interface CoreRouteArgumentInput {
  readonly body: Readonly<Record<string, unknown>>;
  readonly context: ReserbaseRequestContext;
  readonly idempotencyKey: string | undefined;
  readonly parameters: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, string | number>>;
}

function identifier(input: CoreRouteArgumentInput, name: string) {
  return requireIdentifier(input.parameters[name]);
}

function bodyWithIdentifier(
  input: CoreRouteArgumentInput,
  name: string | undefined,
) {
  return Object.freeze({
    ...input.body,
    ...(name === undefined ? {} : { [name]: identifier(input, name) }),
    ...(input.idempotencyKey === undefined
      ? {}
      : { idempotencyKey: input.idempotencyKey }),
  });
}

function scheduleOwner(input: CoreRouteArgumentInput) {
  const kind = input.parameters.ownerKind === "resources"
    ? "RESOURCE"
    : input.parameters.ownerKind === "offerings"
      ? "OFFERING"
      : undefined;
  if (kind === undefined) throw new TypeError("Schedule owner kind is invalid.");
  return createScheduleOwnerReference({
    kind,
    ownerId: requireIdentifier(input.parameters.ownerId),
  });
}

function organizationId(context: ReserbaseRequestContext) {
  return requireIdentifier(context.organizationId);
}

function idempotentBody(input: CoreRouteArgumentInput) {
  return Object.freeze({
    ...input.body,
    ...(input.idempotencyKey === undefined
      ? {}
      : { idempotencyKey: input.idempotencyKey }),
  });
}

export function coreRouteArguments(
  definition: CoreRouteDefinition,
  input: CoreRouteArgumentInput,
): readonly unknown[] {
  const id = definition.identifierParameter;
  switch (definition.adapter) {
    case "NO_ARGUMENTS": return Object.freeze([]);
    case "CURSOR": return Object.freeze([createPublicCursorQuery({
      cursor: input.query.cursor,
      limit: input.query.limit,
    })]);
    case "IDENTIFIER": return Object.freeze([identifier(input, id!)]);
    case "DIRECT": return Object.freeze([bodyWithIdentifier(input, id)]);
    case "CATALOG_CREATE": return Object.freeze([Object.freeze({
      value: input.body,
      ...(input.idempotencyKey === undefined
        ? {}
        : { idempotencyKey: input.idempotencyKey }),
    })]);
    case "CATALOG_UPDATE": return Object.freeze([Object.freeze({
      id: identifier(input, id!),
      value: input.body,
      ...(input.idempotencyKey === undefined
        ? {}
        : { idempotencyKey: input.idempotencyKey }),
    })]);
    case "CATALOG_DEACTIVATE": return Object.freeze([Object.freeze({
      id: identifier(input, id!),
      ...(input.idempotencyKey === undefined
        ? {}
        : { idempotencyKey: input.idempotencyKey }),
    })]);
    case "POLICY_READ": return Object.freeze([Object.freeze({
      policyKey: input.query.policyKey,
      ...(input.query.scopeNodeId === undefined
        ? {}
        : { scopeNodeId: input.query.scopeNodeId }),
      ...(input.query.localOwnerKind === undefined
        ? {}
        : { localOwner: Object.freeze({
            kind: input.query.localOwnerKind,
            ownerId: input.query.localOwnerId,
          }) }),
    })]);
    case "POLICY_PUT": return Object.freeze([Object.freeze({
      assignment: Object.freeze({
        owner: createPolicyOwnerReference({
          kind: input.body.ownerKind as never,
          ownerId: input.body.ownerId as never,
          organizationId: organizationId(input.context),
        }),
        policyKey: input.body.policyKey,
        value: input.body.value,
      }),
      ...(input.idempotencyKey === undefined
        ? {}
        : { idempotencyKey: input.idempotencyKey }),
    })]);
    case "POLICY_REMOVE": return Object.freeze([Object.freeze({
      owner: createPolicyOwnerReference({
        kind: input.body.ownerKind as never,
        ownerId: input.body.ownerId as never,
        organizationId: organizationId(input.context),
      }),
      policyKey: input.body.policyKey,
      ...(input.idempotencyKey === undefined
        ? {}
        : { idempotencyKey: input.idempotencyKey }),
    })]);
    case "SCHEDULE_READ": return Object.freeze([scheduleOwner(input)]);
    case "SCHEDULE_REPLACE": return Object.freeze([Object.freeze({
      owner: scheduleOwner(input),
      schedule: createSchedule(input.body.schedule as CreateScheduleInput),
      ...(input.idempotencyKey === undefined
        ? {}
        : { idempotencyKey: input.idempotencyKey }),
    })]);
    case "AVAILABILITY": {
      const startLocalDate = requireLocalDate(input.query.startLocalDate);
      const endLocalDate = requireLocalDate(input.query.endLocalDate);
      if (startLocalDate > endLocalDate) {
        throw new TypeError("Availability local date range must be ordered.");
      }
      const displayTimeZone = input.query.displayTimeZone;
      if (displayTimeZone !== undefined) requireTimeZone(displayTimeZone);
      return Object.freeze([Object.freeze({
        serviceOfferingId: requireIdentifier(input.query.serviceOfferingId),
        startLocalDate,
        endLocalDate,
        durationMinutes: input.query.durationMinutes,
        displayTimeZone,
      })]);
    }
    case "BOOKING_CREATE": return Object.freeze([
      createPublicBookingCreateCommand(idempotentBody(input)),
    ]);
    case "BOOKING_APPROVE": return Object.freeze([
      createPublicBookingApproveCommand(bodyWithIdentifier(input, "bookingId")),
    ]);
    case "BOOKING_REJECT": return Object.freeze([
      createPublicBookingRejectCommand(bodyWithIdentifier(input, "bookingId")),
    ]);
    case "BOOKING_ASSIGN": return Object.freeze([
      createPublicBookingAssignCommand(bodyWithIdentifier(input, "bookingId")),
    ]);
    case "BOOKING_REASSIGN": return Object.freeze([
      createPublicBookingReassignCommand(bodyWithIdentifier(input, "bookingId")),
    ]);
    case "BOOKING_RESCHEDULE": return Object.freeze([
      createPublicBookingRescheduleCommand(bodyWithIdentifier(input, "bookingId")),
    ]);
    case "BOOKING_PARTY_SIZE": return Object.freeze([
      createPublicBookingPartySizeCommand(bodyWithIdentifier(input, "bookingId")),
    ]);
    case "BOOKING_CANCEL": return Object.freeze([
      createPublicBookingCancelCommand(bodyWithIdentifier(input, "bookingId")),
    ]);
    case "BOOKING_COMPLETE": return Object.freeze([
      createPublicBookingCompleteCommand(bodyWithIdentifier(input, "bookingId")),
    ]);
    case "BOOKING_NO_SHOW": return Object.freeze([
      createPublicBookingNoShowCommand(bodyWithIdentifier(input, "bookingId")),
    ]);
    case "SERIES_CREATE": return Object.freeze([
      createPublicBookingSeriesCreateCommand(idempotentBody(input)),
    ]);
    case "SERIES_OCCURRENCE": return Object.freeze([
      createPublicBookingSeriesOccurrenceEditCommand(
        bodyWithIdentifier(input, "bookingSeriesId"),
      ),
    ]);
    case "SERIES_FORWARD": return Object.freeze([
      createPublicBookingSeriesForwardSplitCommand(
        bodyWithIdentifier(input, "bookingSeriesId"),
      ),
    ]);
    case "SERIES_WHOLE": return Object.freeze([
      createPublicBookingSeriesWholeEditCommand(
        bodyWithIdentifier(input, "bookingSeriesId"),
      ),
    ]);
  }
}

function stringArray(value: unknown) {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function resourceSelections(value: unknown) {
  if (typeof value !== "object" || value === null) return [];
  const selections = (value as { resourceSelections?: unknown }).resourceSelections;
  if (!Array.isArray(selections)) return [];
  return selections.flatMap((selection) => (
    typeof selection === "object"
    && selection !== null
    && (selection as { targetKind?: unknown }).targetKind === "RESOURCE"
    && typeof (selection as { targetId?: unknown }).targetId === "string"
      ? [(selection as { targetId: string }).targetId]
      : []
  ));
}

function unique(values: readonly string[]) {
  return Object.freeze([...new Set(values.map(requireIdentifier))]);
}

export function coreRouteAuthorizationTarget(
  definition: CoreRouteDefinition,
  input: CoreRouteArgumentInput,
  arguments_: readonly unknown[],
): PublicAuthorizationTarget {
  const argument = arguments_[0] as Readonly<Record<string, unknown>> | undefined;
  const value = typeof argument?.value === "object"
    && argument.value !== null
    && !Array.isArray(argument.value)
    ? argument.value as Readonly<Record<string, unknown>>
    : argument;
  const scopeNodeIds = unique([
    ...stringArray(value?.assignedScopeNodeIds),
    ...stringArray(value?.additionalScopeNodeIds),
    ...[value?.scopeNodeId, value?.primaryScopeNodeId]
      .filter(() => definition.operationId !== "scope.create")
      .filter((value): value is string => typeof value === "string"),
    ...(definition.operationId === "scope.create" && typeof value?.parentScopeNodeId === "string"
      ? [value.parentScopeNodeId]
      : []),
    ...(definition.operationId === "scope.move" && typeof argument?.newParentScopeNodeId === "string"
      ? [argument.newParentScopeNodeId]
      : []),
    ...(definition.identifierParameter === "scopeNodeId"
      ? [identifier(input, "scopeNodeId")]
      : []),
  ]);
  const selectedResourceIds = unique([
    ...resourceSelections(value),
    ...stringArray(value?.resourceIds),
  ]);
  const operationId = definition.operationId;
  const target: Record<string, unknown> = {};
  if (scopeNodeIds.length > 0) target.scopeNodeIds = scopeNodeIds;
  if (operationId === "scope.move" && argument?.newParentScopeNodeId === null) {
    target.scopeMoveToRoot = true;
  }
  if (selectedResourceIds.length > 0) target.resourceIds = selectedResourceIds;
  if (definition.identifierParameter === "occurrenceId" && operationId.startsWith("occurrence.")) {
    target.occurrenceId = identifier(input, "occurrenceId");
  }
  if ((operationId.startsWith("booking.")
    && operationId !== "booking.create" && operationId !== "booking.list")
    || operationId === "paymentIntent.create") {
    target.bookingId = identifier(input, "bookingId");
  }
  if (operationId.startsWith("bookingSeries.")) {
    if (operationId !== "bookingSeries.create") {
      target.bookingSeriesId = identifier(input, "bookingSeriesId");
    }
    if (operationId === "bookingSeries.editOccurrence") {
      target.bookingSeriesRecurrenceId = requireIdentifier(argument?.selectedRecurrenceId);
    }
  }
  if (operationId.startsWith("waitlist.") && operationId !== "waitlist.join") {
    if (definition.identifierParameter === "waitlistEntryId") {
      target.waitlistEntryId = identifier(input, "waitlistEntryId");
      if (operationId === "waitlist.promote") {
        target.recordScopeTarget = Object.freeze({ kind: "WAITLIST_ENTRY", id: target.waitlistEntryId });
      }
    }
  }
  if (operationId.startsWith("membership.")) {
    if (definition.identifierParameter === "membershipId") {
      target.membershipId = identifier(input, "membershipId");
    } else if (operationId === "membership.create") {
      target.membershipId = requireIdentifier(value?.membershipId);
    }
    if (Array.isArray(value?.roles)) target.membershipRoles = value.roles;
    if (Array.isArray(value?.permissionIds)) target.membershipPermissionIds = value.permissionIds;
  }
  if (operationId === "bookingSeries.create" && typeof argument?.serviceOfferingId === "string") {
    target.catalogTarget = Object.freeze({ kind: "SERVICE_OFFERING", targetId: requireIdentifier(argument.serviceOfferingId) });
  }
  const identifierParameter = definition.identifierParameter;
  if (identifierParameter === "resourcePoolId" || identifierParameter === "serviceId"
    || identifierParameter === "paymentIntentId" || identifierParameter === "refundIntentId") {
    const kinds = { resourcePoolId: "RESOURCE_POOL", serviceId: "SERVICE", paymentIntentId: "PAYMENT_INTENT", refundIntentId: "REFUND_INTENT" } as const;
    target.recordScopeTarget = Object.freeze({ kind: kinds[identifierParameter], id: identifier(input, identifierParameter) });
  }
  let owner: Readonly<{ kind?: unknown; ownerId?: unknown }> | undefined;
  if (operationId === "schedule.read" || operationId === "schedule.replace") {
    owner = (operationId === "schedule.replace" ? argument?.owner : argument) as
      | ReturnType<typeof scheduleOwner>
      | undefined;
  } else if (operationId.startsWith("policy.")) {
    const assignment = argument?.assignment as Readonly<{ owner?: unknown }> | undefined;
    owner = (argument?.localOwner ?? argument?.owner ?? assignment?.owner) as typeof owner;
  }
  if (owner?.kind === "RESOURCE") {
    const targetId = requireIdentifier(owner.ownerId);
    target.resourceIds = Object.freeze([targetId]);
    target.catalogTarget = Object.freeze({ kind: "RESOURCE", targetId });
  } else if (owner?.kind === "OFFERING") {
    const offeringId = requireIdentifier(owner.ownerId);
    target.catalogTarget = Object.freeze({ kind: "SERVICE_OFFERING", targetId: offeringId });
    if (operationId === "policy.readResolved" && scopeNodeIds.length === 0) {
      target.visibleServiceOfferingId = offeringId;
    }
  } else if (owner?.kind === "SCOPE") {
    target.scopeNodeIds = unique([...scopeNodeIds, requireIdentifier(owner.ownerId)]);
  }
  if (operationId.startsWith("resource.") && operationId !== "resource.list") {
    const principalOwner = operationId === "resource.create"
      && typeof value?.ownership === "object"
      && value.ownership !== null
      && (value.ownership as { kind?: unknown }).kind === "PRINCIPAL"
      ? (value.ownership as { principalId?: unknown }).principalId
      : undefined;
    const resourceId = operationId === "resource.create"
      ? value?.resourceId
      : definition.identifierParameter === "resourceId"
        ? identifier(input, "resourceId")
        : undefined;
    if (typeof principalOwner === "string") {
      target.catalogTarget = Object.freeze({
        kind: "REQUEST_PRINCIPAL",
        principalId: requireIdentifier(principalOwner),
      });
    } else if (operationId !== "resource.create" && typeof resourceId === "string") {
      target.catalogTarget = Object.freeze({ kind: "RESOURCE", targetId: resourceId });
    }
  }
  if (
    operationId.startsWith("serviceOffering.")
    && operationId !== "serviceOffering.list"
  ) {
    const principalOwner = operationId === "serviceOffering.create"
      && typeof value?.ownership === "object"
      && value.ownership !== null
      && (value.ownership as { kind?: unknown }).kind === "PRINCIPAL"
      ? (value.ownership as { principalId?: unknown }).principalId
      : undefined;
    const serviceOfferingId = operationId === "serviceOffering.create"
      ? value?.serviceOfferingId
      : definition.identifierParameter === "serviceOfferingId"
        ? identifier(input, "serviceOfferingId")
        : undefined;
    if (typeof principalOwner === "string") {
      target.catalogTarget = Object.freeze({
        kind: "REQUEST_PRINCIPAL",
        principalId: requireIdentifier(principalOwner),
      });
    } else if (
      operationId !== "serviceOffering.create"
      && typeof serviceOfferingId === "string"
    ) {
      target.catalogTarget = Object.freeze({
        kind: "SERVICE_OFFERING",
        targetId: serviceOfferingId,
      });
    }
  }
  if (operationId === "availability.read" && typeof argument?.serviceOfferingId === "string") {
    target.visibleServiceOfferingId = requireIdentifier(argument.serviceOfferingId);
  } else if (operationId === "serviceOffering.read") {
    target.visibleServiceOfferingId = identifier(input, "serviceOfferingId");
  } else if (/^(resource|resourcePool|service|serviceOffering|occurrence)\.(list|read)$/u.test(operationId)
    && typeof input.query.serviceOfferingId === "string") {
    target.visibleServiceOfferingId = requireIdentifier(input.query.serviceOfferingId);
  }
  return Object.freeze(target) as PublicAuthorizationTarget;
}

export function coreBoundAuthorizationTarget(
  definition: CoreRouteDefinition,
  context: ReserbaseRequestContext,
  supplied: PublicAuthorizationTarget,
  arguments_: readonly unknown[],
): PublicAuthorizationTarget {
  const first = arguments_[0];
  if (first === undefined) return supplied;
  const parameter = definition.identifierParameter;
  const command = typeof first === "object" && first !== null
    ? first as Readonly<Record<string, unknown>> : undefined;
  const targetId = parameter === undefined ? undefined
    : definition.adapter === "IDENTIFIER" ? first
      : definition.adapter === "CATALOG_UPDATE" || definition.adapter === "CATALOG_DEACTIVATE"
        ? command?.id : command?.[parameter];
  const derived = coreRouteAuthorizationTarget(definition, {
    body: {},
    context,
    idempotencyKey: undefined,
    parameters: parameter === undefined ? {} : { [parameter]: requireIdentifier(targetId) },
    query: supplied.visibleServiceOfferingId === undefined ? {} : { serviceOfferingId: supplied.visibleServiceOfferingId },
  }, arguments_);
  return derived;
}
