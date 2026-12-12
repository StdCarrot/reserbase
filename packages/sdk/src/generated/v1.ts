const PATH_BASE = new URL("https://reserbase.invalid/");
const ENCODED_SEPARATOR = /%(?:2f|5c)/i;
const INVALID_PERCENT_ESCAPE = /%(?![0-9a-f]{2})/i;

export function canonicalMountPath(value: unknown): string {
  if (
    typeof value !== "string"
    || value.length < 2
    || !value.startsWith("/")
    || value.endsWith("/")
    || value.includes("//")
    || value.includes("\\")
    || value.includes("?")
    || value.includes("#")
    || ENCODED_SEPARATOR.test(value)
    || INVALID_PERCENT_ESCAPE.test(value)
  ) {
    throw new TypeError("Public mount paths must be canonical absolute paths");
  }

  const parsed = new URL(value, PATH_BASE);
  if (
    parsed.origin !== PATH_BASE.origin
    || parsed.pathname !== value
    || parsed.search !== ""
    || parsed.hash !== ""
  ) {
    throw new TypeError("Public mount paths must be canonical absolute paths");
  }

  return value;
}

export type JsonPrimitive = null | boolean | number | string;
export type JsonValue = JsonPrimitive | JsonObject | readonly JsonValue[];
export interface JsonObject { readonly [key: string]: JsonValue | undefined }

export type ResultPolicy = "APPLICATION" | "ONE_TIME_SECRET";

export interface OneTimeSecretIssuance<
  TResource,
  TSecret extends string | null = TResource extends
    ApiCredentialResource | ApplicationPasswordResource
    ? string
    : string | null,
> {
  readonly resource: TResource;
  readonly secret: TSecret;
}

export interface ApiCredentialResource {
  readonly credentialId: string;
  readonly organizationId: string;
  readonly principalId: string;
  readonly subjectKind: "USER" | "SERVICE_PRINCIPAL";
  readonly label: string;
  readonly scopes: readonly string[];
  readonly createdAt: string;
  readonly expiresAt: string | null;
  readonly lastUsedAt: string | null;
  readonly revokedAt: string | null;
}

export interface ApplicationPasswordResource {
  readonly applicationPasswordId: string;
  readonly organizationId: string;
  readonly principalId: string;
  readonly label: string;
  readonly scopes: readonly string[];
  readonly createdAt: string;
  readonly expiresAt: string | null;
  readonly lastUsedAt: string | null;
  readonly revokedAt: string | null;
}

export interface OAuthClientResource {
  readonly clientId: string;
  readonly clientType: "PUBLIC" | "CONFIDENTIAL";
  readonly redirectUris: readonly string[];
  readonly grantTypes: readonly string[];
  readonly scopes: readonly string[];
}

export interface WebhookSubscriptionResource {
  readonly organizationId: string;
  readonly subscriptionId: string;
  readonly endpointUrl: string;
  readonly eventTypes: readonly string[];
  readonly state: "ACTIVE" | "DISABLED";
  readonly signingVersion: number;
  readonly previousSigningValidUntil: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly disabledAt: string | null;
}

export interface OperationalProbe {
  readonly components: readonly OperationalComponent[];
}

export interface OperationalComponent {
  readonly name: string;
  readonly status: "available" | "degraded" | "unavailable";
  readonly errorCode?: string;
}

export interface OperationalMigrationCurrent {
  readonly status: "current";
  readonly dialect: "postgres" | "mysql" | "sqlite";
  readonly applied: number;
  readonly pending: number;
  readonly warnings: readonly "SQLITE_SINGLE_NODE_ONLY"[];
}

export interface OperationalMigrationPending {
  readonly status: "pending";
  readonly dialect: "postgres" | "mysql" | "sqlite";
  readonly applied: number;
  readonly pending: number;
  readonly warnings: readonly "SQLITE_SINGLE_NODE_ONLY"[];
}

export interface OperationalMigrationUnavailable {
  readonly status: "unavailable";
  readonly dialect?: "postgres" | "mysql" | "sqlite";
  readonly errorCode: "MIGRATION_CHECK_FAILED" | "MIGRATION_CHECK_TIMEOUT" | "MIGRATION_CHECK_NOT_CONFIGURED";
  readonly warnings: readonly "SQLITE_SINGLE_NODE_ONLY"[];
}

export type DiagnosticInput = Pick<OperationInput, "headers" | "signal">;

export interface ApiErrorBody {
  readonly code: string;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly requestId: string;
}

export const CORE_OPERATIONS = Object.freeze([
  {
    operationId: "apiCredential.create",
    method: "POST",
    path: "/credentials/api",
    resultPolicy: "ONE_TIME_SECRET"
  },
  {
    operationId: "apiCredential.list",
    method: "GET",
    path: "/credentials/api",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "apiCredential.revoke",
    method: "DELETE",
    path: "/credentials/api/{credentialId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "applicationPassword.create",
    method: "POST",
    path: "/credentials/caldav",
    resultPolicy: "ONE_TIME_SECRET"
  },
  {
    operationId: "applicationPassword.list",
    method: "GET",
    path: "/credentials/caldav",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "applicationPassword.revoke",
    method: "DELETE",
    path: "/credentials/caldav/{applicationPasswordId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "audit.list",
    method: "GET",
    path: "/audit",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "audit.read",
    method: "GET",
    path: "/audit/{auditEntryId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "authSession.list",
    method: "GET",
    path: "/system/auth-sessions",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "authSession.revoke",
    method: "DELETE",
    path: "/system/auth-sessions/{sessionId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "availability.read",
    method: "GET",
    path: "/availability",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "booking.approve",
    method: "POST",
    path: "/bookings/{bookingId}/approve",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "booking.assign",
    method: "POST",
    path: "/bookings/{bookingId}/assign",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "booking.cancel",
    method: "POST",
    path: "/bookings/{bookingId}/cancel",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "booking.changePartySize",
    method: "POST",
    path: "/bookings/{bookingId}/party-size",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "booking.complete",
    method: "POST",
    path: "/bookings/{bookingId}/complete",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "booking.confirmHold",
    method: "POST",
    path: "/bookings/{bookingId}/confirm-hold",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "booking.create",
    method: "POST",
    path: "/bookings",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "booking.list",
    method: "GET",
    path: "/bookings",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "booking.markNoShow",
    method: "POST",
    path: "/bookings/{bookingId}/no-show",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "booking.read",
    method: "GET",
    path: "/bookings/{bookingId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "booking.reassign",
    method: "POST",
    path: "/bookings/{bookingId}/reassign",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "booking.reject",
    method: "POST",
    path: "/bookings/{bookingId}/reject",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "booking.reschedule",
    method: "POST",
    path: "/bookings/{bookingId}/reschedule",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "bookingSeries.create",
    method: "POST",
    path: "/booking-series",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "bookingSeries.editOccurrence",
    method: "POST",
    path: "/booking-series/{bookingSeriesId}/occurrence",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "bookingSeries.editWhole",
    method: "POST",
    path: "/booking-series/{bookingSeriesId}/whole",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "bookingSeries.read",
    method: "GET",
    path: "/booking-series/{bookingSeriesId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "bookingSeries.splitForward",
    method: "POST",
    path: "/booking-series/{bookingSeriesId}/split-forward",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "deadLetter.list",
    method: "GET",
    path: "/dead-letters",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "deadLetter.read",
    method: "GET",
    path: "/dead-letters/{eventId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "deadLetter.replay",
    method: "POST",
    path: "/dead-letters/{eventId}/replay",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "externalIdentity.link",
    method: "POST",
    path: "/system/external-identities",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "externalIdentity.list",
    method: "GET",
    path: "/system/external-identities",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "externalIdentity.revoke",
    method: "DELETE",
    path: "/system/external-identities/{externalIdentityId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "membership.create",
    method: "POST",
    path: "/memberships",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "membership.deactivate",
    method: "DELETE",
    path: "/memberships/{membershipId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "membership.list",
    method: "GET",
    path: "/memberships",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "membership.read",
    method: "GET",
    path: "/memberships/{membershipId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "membership.update",
    method: "PATCH",
    path: "/memberships/{membershipId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "multiFactor.read",
    method: "GET",
    path: "/system/users/{principalId}/multi-factor",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "multiFactor.reset",
    method: "DELETE",
    path: "/system/users/{principalId}/multi-factor",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "notificationTemplate.disable",
    method: "DELETE",
    path: "/notification-templates/{templateId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "notificationTemplate.list",
    method: "GET",
    path: "/notification-templates",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "notificationTemplate.put",
    method: "PUT",
    path: "/notification-templates/{templateId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "notificationTemplate.read",
    method: "GET",
    path: "/notification-templates/{templateId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "oauthClient.create",
    method: "POST",
    path: "/system/oauth-clients",
    resultPolicy: "ONE_TIME_SECRET"
  },
  {
    operationId: "oauthClient.list",
    method: "GET",
    path: "/system/oauth-clients",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "oauthClient.revoke",
    method: "DELETE",
    path: "/system/oauth-clients/{clientId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "occurrence.create",
    method: "POST",
    path: "/occurrences",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "occurrence.deactivate",
    method: "DELETE",
    path: "/occurrences/{occurrenceId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "occurrence.list",
    method: "GET",
    path: "/occurrences",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "occurrence.read",
    method: "GET",
    path: "/occurrences/{occurrenceId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "occurrence.update",
    method: "PATCH",
    path: "/occurrences/{occurrenceId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "organization.read",
    method: "GET",
    path: "/organization",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "organization.update",
    method: "PATCH",
    path: "/organization",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "paymentIntent.cancel",
    method: "POST",
    path: "/payment-intents/{paymentIntentId}/cancel",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "paymentIntent.create",
    method: "POST",
    path: "/bookings/{bookingId}/payment-intents",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "paymentIntent.reconcile",
    method: "POST",
    path: "/payment-intents/{paymentIntentId}/reconcile",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "policy.putOverride",
    method: "PUT",
    path: "/policies/override",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "policy.readResolved",
    method: "GET",
    path: "/policies/resolved",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "policy.removeOverride",
    method: "POST",
    path: "/policies/override/remove",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "providerState.list",
    method: "GET",
    path: "/provider-state",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "refundIntent.createFull",
    method: "POST",
    path: "/payment-intents/{paymentIntentId}/refunds/full",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "refundIntent.createPartial",
    method: "POST",
    path: "/payment-intents/{paymentIntentId}/refunds/partial",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "refundIntent.reconcile",
    method: "POST",
    path: "/refund-intents/{refundIntentId}/reconcile",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "resource.create",
    method: "POST",
    path: "/resources",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "resource.deactivate",
    method: "DELETE",
    path: "/resources/{resourceId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "resource.list",
    method: "GET",
    path: "/resources",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "resource.read",
    method: "GET",
    path: "/resources/{resourceId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "resource.update",
    method: "PATCH",
    path: "/resources/{resourceId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "resourcePool.create",
    method: "POST",
    path: "/resource-pools",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "resourcePool.deactivate",
    method: "DELETE",
    path: "/resource-pools/{resourcePoolId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "resourcePool.list",
    method: "GET",
    path: "/resource-pools",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "resourcePool.read",
    method: "GET",
    path: "/resource-pools/{resourcePoolId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "resourcePool.update",
    method: "PATCH",
    path: "/resource-pools/{resourcePoolId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "schedule.read",
    method: "GET",
    path: "/schedules/{ownerKind}/{ownerId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "schedule.replace",
    method: "PUT",
    path: "/schedules/{ownerKind}/{ownerId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "scope.create",
    method: "POST",
    path: "/scopes",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "scope.deactivate",
    method: "DELETE",
    path: "/scopes/{scopeNodeId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "scope.list",
    method: "GET",
    path: "/scopes",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "scope.move",
    method: "POST",
    path: "/scopes/{scopeNodeId}/move",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "scope.read",
    method: "GET",
    path: "/scopes/{scopeNodeId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "scope.update",
    method: "PATCH",
    path: "/scopes/{scopeNodeId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "service.create",
    method: "POST",
    path: "/services",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "service.deactivate",
    method: "DELETE",
    path: "/services/{serviceId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "service.list",
    method: "GET",
    path: "/services",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "service.read",
    method: "GET",
    path: "/services/{serviceId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "service.update",
    method: "PATCH",
    path: "/services/{serviceId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "serviceOffering.create",
    method: "POST",
    path: "/service-offerings",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "serviceOffering.deactivate",
    method: "DELETE",
    path: "/service-offerings/{serviceOfferingId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "serviceOffering.list",
    method: "GET",
    path: "/service-offerings",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "serviceOffering.read",
    method: "GET",
    path: "/service-offerings/{serviceOfferingId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "serviceOffering.update",
    method: "PATCH",
    path: "/service-offerings/{serviceOfferingId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "signingKey.list",
    method: "GET",
    path: "/system/signing-keys",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "signingKey.revoke",
    method: "DELETE",
    path: "/system/signing-keys/{keyId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "signingKey.rotate",
    method: "POST",
    path: "/system/signing-keys/rotate",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "systemOrganization.create",
    method: "POST",
    path: "/system/organizations",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "systemOrganization.deactivate",
    method: "DELETE",
    path: "/system/organizations/{organizationId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "systemOrganization.list",
    method: "GET",
    path: "/system/organizations",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "systemOrganization.read",
    method: "GET",
    path: "/system/organizations/{organizationId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "systemOrganization.update",
    method: "PATCH",
    path: "/system/organizations/{organizationId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "user.create",
    method: "POST",
    path: "/system/users",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "user.list",
    method: "GET",
    path: "/system/users",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "waitlist.accept",
    method: "POST",
    path: "/waitlist/{waitlistEntryId}/accept",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "waitlist.join",
    method: "POST",
    path: "/waitlist",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "waitlist.leave",
    method: "DELETE",
    path: "/waitlist/{waitlistEntryId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "waitlist.listManaged",
    method: "GET",
    path: "/waitlist/managed",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "waitlist.promote",
    method: "POST",
    path: "/waitlist/{waitlistEntryId}/promote",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "waitlist.readOwn",
    method: "GET",
    path: "/waitlist/{waitlistEntryId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "webhookSubscription.create",
    method: "POST",
    path: "/webhook-subscriptions",
    resultPolicy: "ONE_TIME_SECRET"
  },
  {
    operationId: "webhookSubscription.disable",
    method: "DELETE",
    path: "/webhook-subscriptions/{subscriptionId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "webhookSubscription.inspect",
    method: "GET",
    path: "/webhook-subscriptions/{subscriptionId}/deliveries",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "webhookSubscription.read",
    method: "GET",
    path: "/webhook-subscriptions/{subscriptionId}",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "webhookSubscription.rotate",
    method: "POST",
    path: "/webhook-subscriptions/{subscriptionId}/rotate",
    resultPolicy: "ONE_TIME_SECRET"
  },
  {
    operationId: "webhookSubscription.test",
    method: "POST",
    path: "/webhook-subscriptions/{subscriptionId}/test",
    resultPolicy: "APPLICATION"
  },
  {
    operationId: "webhookSubscription.update",
    method: "PATCH",
    path: "/webhook-subscriptions/{subscriptionId}",
    resultPolicy: "APPLICATION"
  }
].map((operation) => (
  Object.freeze(operation)
))) as readonly Readonly<{
  operationId: string;
  method: string;
  path: string;
  resultPolicy: ResultPolicy;
}>[];

export type CoreOperationId = "apiCredential.create"
  | "apiCredential.list"
  | "apiCredential.revoke"
  | "applicationPassword.create"
  | "applicationPassword.list"
  | "applicationPassword.revoke"
  | "audit.list"
  | "audit.read"
  | "authSession.list"
  | "authSession.revoke"
  | "availability.read"
  | "booking.approve"
  | "booking.assign"
  | "booking.cancel"
  | "booking.changePartySize"
  | "booking.complete"
  | "booking.confirmHold"
  | "booking.create"
  | "booking.list"
  | "booking.markNoShow"
  | "booking.read"
  | "booking.reassign"
  | "booking.reject"
  | "booking.reschedule"
  | "bookingSeries.create"
  | "bookingSeries.editOccurrence"
  | "bookingSeries.editWhole"
  | "bookingSeries.read"
  | "bookingSeries.splitForward"
  | "deadLetter.list"
  | "deadLetter.read"
  | "deadLetter.replay"
  | "externalIdentity.link"
  | "externalIdentity.list"
  | "externalIdentity.revoke"
  | "membership.create"
  | "membership.deactivate"
  | "membership.list"
  | "membership.read"
  | "membership.update"
  | "multiFactor.read"
  | "multiFactor.reset"
  | "notificationTemplate.disable"
  | "notificationTemplate.list"
  | "notificationTemplate.put"
  | "notificationTemplate.read"
  | "oauthClient.create"
  | "oauthClient.list"
  | "oauthClient.revoke"
  | "occurrence.create"
  | "occurrence.deactivate"
  | "occurrence.list"
  | "occurrence.read"
  | "occurrence.update"
  | "organization.read"
  | "organization.update"
  | "paymentIntent.cancel"
  | "paymentIntent.create"
  | "paymentIntent.reconcile"
  | "policy.putOverride"
  | "policy.readResolved"
  | "policy.removeOverride"
  | "providerState.list"
  | "refundIntent.createFull"
  | "refundIntent.createPartial"
  | "refundIntent.reconcile"
  | "resource.create"
  | "resource.deactivate"
  | "resource.list"
  | "resource.read"
  | "resource.update"
  | "resourcePool.create"
  | "resourcePool.deactivate"
  | "resourcePool.list"
  | "resourcePool.read"
  | "resourcePool.update"
  | "schedule.read"
  | "schedule.replace"
  | "scope.create"
  | "scope.deactivate"
  | "scope.list"
  | "scope.move"
  | "scope.read"
  | "scope.update"
  | "service.create"
  | "service.deactivate"
  | "service.list"
  | "service.read"
  | "service.update"
  | "serviceOffering.create"
  | "serviceOffering.deactivate"
  | "serviceOffering.list"
  | "serviceOffering.read"
  | "serviceOffering.update"
  | "signingKey.list"
  | "signingKey.revoke"
  | "signingKey.rotate"
  | "systemOrganization.create"
  | "systemOrganization.deactivate"
  | "systemOrganization.list"
  | "systemOrganization.read"
  | "systemOrganization.update"
  | "user.create"
  | "user.list"
  | "waitlist.accept"
  | "waitlist.join"
  | "waitlist.leave"
  | "waitlist.listManaged"
  | "waitlist.promote"
  | "waitlist.readOwn"
  | "webhookSubscription.create"
  | "webhookSubscription.disable"
  | "webhookSubscription.inspect"
  | "webhookSubscription.read"
  | "webhookSubscription.rotate"
  | "webhookSubscription.test"
  | "webhookSubscription.update";

export interface OperationInput {
  readonly path?: Readonly<Record<string, string>>;
  readonly query?: Readonly<Record<string, string | number | boolean | null | undefined>>;
  readonly body?: JsonObject;
  readonly organizationId?: string;
  readonly idempotencyKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export type OneTimeSecretOperationInput =
  Omit<OperationInput, "idempotencyKey">
  & { readonly idempotencyKey?: never };

export interface BookingCreateInput extends OperationInput {
  readonly body?: JsonObject & { readonly extensionData?: JsonObject };
}

export type AvailabilityReadQuery = {
  readonly serviceOfferingId: string;
  readonly startLocalDate: string;
  readonly endLocalDate: string;
  readonly durationMinutes: number;
  readonly displayTimeZone?: string;
};

export interface AvailabilityReadInput extends OperationInput {
  readonly query: AvailabilityReadQuery;
}

export interface ReserbaseClientConfig {
  readonly baseUrl: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly headers?: Readonly<Record<string, string>>;
  readonly credentials?: RequestCredentials;
}

export class ReserbaseApiError extends Error {
  readonly code: string;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly requestId: string;
  readonly status: number;

  constructor(status: number, body: ApiErrorBody) {
    super(body.message);
    this.name = "ReserbaseApiError";
    this.status = status;
    this.code = body.code;
    this.requestId = body.requestId;
    if (body.details !== undefined) this.details = body.details;
  }
}

const operationsById = new Map(CORE_OPERATIONS.map((operation) => (
  [operation.operationId as CoreOperationId, operation]
)));

type ResponseSchema = Readonly<{
  $ref?: string;
  type?: string | readonly string[];
  required?: readonly string[];
  additionalProperties?: boolean | ResponseSchema;
  properties?: Readonly<Record<string, ResponseSchema>>;
  oneOf?: readonly ResponseSchema[];
  items?: ResponseSchema;
  enum?: readonly JsonPrimitive[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  format?: string;
}>;

const responseSchemas: Readonly<Record<string, ResponseSchema>> =
  {
  "OperationalProbe": {
    "type": "object",
    "additionalProperties": false,
    "required": [
      "components"
    ],
    "properties": {
      "components": {
        "type": "array",
        "items": {
          "$ref": "#/components/schemas/OperationalComponent"
        }
      }
    }
  },
  "OperationalComponent": {
    "type": "object",
    "additionalProperties": false,
    "required": [
      "name",
      "status"
    ],
    "properties": {
      "name": {
        "type": "string"
      },
      "status": {
        "type": "string",
        "enum": [
          "available",
          "degraded",
          "unavailable"
        ]
      },
      "errorCode": {
        "type": "string"
      }
    }
  },
  "OperationalMigrationCurrent": {
    "type": "object",
    "additionalProperties": false,
    "required": [
      "status",
      "dialect",
      "applied",
      "pending",
      "warnings"
    ],
    "properties": {
      "status": {
        "type": "string",
        "enum": [
          "current"
        ]
      },
      "dialect": {
        "type": "string",
        "enum": [
          "postgres",
          "mysql",
          "sqlite"
        ]
      },
      "applied": {
        "type": "integer",
        "minimum": 0
      },
      "pending": {
        "type": "integer",
        "minimum": 0,
        "maximum": 0
      },
      "warnings": {
        "type": "array",
        "items": {
          "type": "string",
          "enum": [
            "SQLITE_SINGLE_NODE_ONLY"
          ]
        }
      }
    }
  },
  "OperationalMigrationPending": {
    "type": "object",
    "additionalProperties": false,
    "required": [
      "status",
      "dialect",
      "applied",
      "pending",
      "warnings"
    ],
    "properties": {
      "status": {
        "type": "string",
        "enum": [
          "pending"
        ]
      },
      "dialect": {
        "type": "string",
        "enum": [
          "postgres",
          "mysql",
          "sqlite"
        ]
      },
      "applied": {
        "type": "integer",
        "minimum": 0
      },
      "pending": {
        "type": "integer",
        "minimum": 1
      },
      "warnings": {
        "type": "array",
        "items": {
          "type": "string",
          "enum": [
            "SQLITE_SINGLE_NODE_ONLY"
          ]
        }
      }
    }
  },
  "OperationalMigrationUnavailable": {
    "type": "object",
    "additionalProperties": false,
    "required": [
      "status",
      "errorCode",
      "warnings"
    ],
    "properties": {
      "status": {
        "type": "string",
        "enum": [
          "unavailable"
        ]
      },
      "dialect": {
        "type": "string",
        "enum": [
          "postgres",
          "mysql",
          "sqlite"
        ]
      },
      "errorCode": {
        "type": "string",
        "enum": [
          "MIGRATION_CHECK_FAILED",
          "MIGRATION_CHECK_TIMEOUT",
          "MIGRATION_CHECK_NOT_CONFIGURED"
        ]
      },
      "warnings": {
        "type": "array",
        "items": {
          "type": "string",
          "enum": [
            "SQLITE_SINGLE_NODE_ONLY"
          ]
        }
      }
    }
  },
  "ApiError": {
    "type": "object",
    "additionalProperties": false,
    "required": [
      "code",
      "message",
      "requestId"
    ],
    "properties": {
      "code": {
        "type": "string"
      },
      "message": {
        "type": "string"
      },
      "details": {
        "type": "object",
        "additionalProperties": true
      },
      "requestId": {
        "type": "string"
      }
    }
  }
};
const applicationContracts: Readonly<Record<CoreOperationId, Readonly<{
  queryFields: readonly string[];
  requiredQueryFields?: readonly string[];
  schema: ResponseSchema | null;
}>>> = {
  "apiCredential.create": {"queryFields":[],"schema":{"type":"object","additionalProperties":false,"required":["resource","secret"],"properties":{"resource":{"type":"object","additionalProperties":false,"required":["credentialId","organizationId","principalId","subjectKind","label","scopes","createdAt","expiresAt","lastUsedAt","revokedAt"],"properties":{"credentialId":{"type":"string","minLength":1},"organizationId":{"type":"string","minLength":1},"principalId":{"type":"string","minLength":1},"subjectKind":{"type":"string","enum":["USER","SERVICE_PRINCIPAL"]},"label":{"type":"string","minLength":1},"scopes":{"type":"array","items":{"type":"string"}},"createdAt":{"type":"string","format":"date-time"},"expiresAt":{"type":["string","null"],"format":"date-time"},"lastUsedAt":{"type":["string","null"],"format":"date-time"},"revokedAt":{"type":["string","null"],"format":"date-time"}}},"secret":{"type":"string","minLength":1,"maxLength":4096}}}},
  "apiCredential.list": {"queryFields":[],"schema":{}},
  "apiCredential.revoke": {"queryFields":[],"schema":null},
  "applicationPassword.create": {"queryFields":[],"schema":{"type":"object","additionalProperties":false,"required":["resource","secret"],"properties":{"resource":{"type":"object","additionalProperties":false,"required":["applicationPasswordId","organizationId","principalId","label","scopes","createdAt","expiresAt","lastUsedAt","revokedAt"],"properties":{"applicationPasswordId":{"type":"string","minLength":1},"organizationId":{"type":"string","minLength":1},"principalId":{"type":"string","minLength":1},"label":{"type":"string","minLength":1},"scopes":{"type":"array","items":{"type":"string"}},"createdAt":{"type":"string","format":"date-time"},"expiresAt":{"type":["string","null"],"format":"date-time"},"lastUsedAt":{"type":["string","null"],"format":"date-time"},"revokedAt":{"type":["string","null"],"format":"date-time"}}},"secret":{"type":"string","minLength":1,"maxLength":4096}}}},
  "applicationPassword.list": {"queryFields":[],"schema":{}},
  "applicationPassword.revoke": {"queryFields":[],"schema":null},
  "audit.list": {"queryFields":["cursor","limit","serviceOfferingId"],"schema":{}},
  "audit.read": {"queryFields":["serviceOfferingId"],"schema":{}},
  "authSession.list": {"queryFields":["cursor","limit","serviceOfferingId"],"schema":{}},
  "authSession.revoke": {"queryFields":[],"schema":null},
  "availability.read": {"queryFields":["serviceOfferingId","startLocalDate","endLocalDate","durationMinutes","displayTimeZone"],"requiredQueryFields":["serviceOfferingId","startLocalDate","endLocalDate","durationMinutes"],"schema":{}},
  "booking.approve": {"queryFields":[],"schema":{}},
  "booking.assign": {"queryFields":[],"schema":{}},
  "booking.cancel": {"queryFields":[],"schema":{}},
  "booking.changePartySize": {"queryFields":[],"schema":{}},
  "booking.complete": {"queryFields":[],"schema":{}},
  "booking.confirmHold": {"queryFields":[],"schema":{"type":"object","additionalProperties":false,"required":["allocationIds","bookingId","endInstant","partySize","startInstant","status"],"properties":{"allocationIds":{"type":"array","items":{"type":"string","minLength":1}},"bookingId":{"type":"string","minLength":1},"endInstant":{"type":"string","format":"date-time"},"partySize":{"type":"integer","minimum":1},"startInstant":{"type":"string","format":"date-time"},"status":{"type":"string","enum":["CONFIRMED"]}}}},
  "booking.create": {"queryFields":[],"schema":{}},
  "booking.list": {"queryFields":["cursor","limit","serviceOfferingId"],"schema":{}},
  "booking.markNoShow": {"queryFields":[],"schema":{}},
  "booking.read": {"queryFields":["serviceOfferingId"],"schema":{}},
  "booking.reassign": {"queryFields":[],"schema":{}},
  "booking.reject": {"queryFields":[],"schema":{}},
  "booking.reschedule": {"queryFields":[],"schema":{}},
  "bookingSeries.create": {"queryFields":[],"schema":{}},
  "bookingSeries.editOccurrence": {"queryFields":[],"schema":{}},
  "bookingSeries.editWhole": {"queryFields":[],"schema":{}},
  "bookingSeries.read": {"queryFields":["serviceOfferingId"],"schema":{}},
  "bookingSeries.splitForward": {"queryFields":[],"schema":{}},
  "deadLetter.list": {"queryFields":["cursor","limit"],"schema":{}},
  "deadLetter.read": {"queryFields":[],"schema":{}},
  "deadLetter.replay": {"queryFields":[],"schema":{}},
  "externalIdentity.link": {"queryFields":[],"schema":{}},
  "externalIdentity.list": {"queryFields":["cursor","limit","serviceOfferingId"],"schema":{}},
  "externalIdentity.revoke": {"queryFields":[],"schema":null},
  "membership.create": {"queryFields":[],"schema":{}},
  "membership.deactivate": {"queryFields":[],"schema":null},
  "membership.list": {"queryFields":["cursor","limit","serviceOfferingId"],"schema":{}},
  "membership.read": {"queryFields":["serviceOfferingId"],"schema":{}},
  "membership.update": {"queryFields":[],"schema":{}},
  "multiFactor.read": {"queryFields":["serviceOfferingId"],"schema":{}},
  "multiFactor.reset": {"queryFields":[],"schema":null},
  "notificationTemplate.disable": {"queryFields":[],"schema":null},
  "notificationTemplate.list": {"queryFields":["cursor","limit"],"schema":{}},
  "notificationTemplate.put": {"queryFields":[],"schema":{}},
  "notificationTemplate.read": {"queryFields":[],"schema":{}},
  "oauthClient.create": {"queryFields":[],"schema":{"type":"object","additionalProperties":false,"required":["resource","secret"],"properties":{"resource":{"type":"object","additionalProperties":false,"required":["clientId","clientType","redirectUris","grantTypes","scopes"],"properties":{"clientId":{"type":"string","minLength":1},"clientType":{"type":"string","enum":["PUBLIC","CONFIDENTIAL"]},"redirectUris":{"type":"array","items":{"type":"string"}},"grantTypes":{"type":"array","items":{"type":"string"}},"scopes":{"type":"array","items":{"type":"string"}}}},"secret":{"type":["string","null"],"minLength":1,"maxLength":4096}}}},
  "oauthClient.list": {"queryFields":["cursor","limit","serviceOfferingId"],"schema":{}},
  "oauthClient.revoke": {"queryFields":[],"schema":null},
  "occurrence.create": {"queryFields":[],"schema":{}},
  "occurrence.deactivate": {"queryFields":[],"schema":null},
  "occurrence.list": {"queryFields":["cursor","limit","serviceOfferingId"],"schema":{}},
  "occurrence.read": {"queryFields":["serviceOfferingId"],"schema":{}},
  "occurrence.update": {"queryFields":[],"schema":{}},
  "organization.read": {"queryFields":[],"schema":{}},
  "organization.update": {"queryFields":[],"schema":{}},
  "paymentIntent.cancel": {"queryFields":[],"schema":{}},
  "paymentIntent.create": {"queryFields":[],"schema":{}},
  "paymentIntent.reconcile": {"queryFields":[],"schema":{}},
  "policy.putOverride": {"queryFields":[],"schema":{}},
  "policy.readResolved": {"queryFields":["policyKey","scopeNodeId","localOwnerKind","localOwnerId","serviceOfferingId"],"schema":{}},
  "policy.removeOverride": {"queryFields":[],"schema":null},
  "providerState.list": {"queryFields":["cursor","limit"],"schema":{}},
  "refundIntent.createFull": {"queryFields":[],"schema":{}},
  "refundIntent.createPartial": {"queryFields":[],"schema":{}},
  "refundIntent.reconcile": {"queryFields":[],"schema":{}},
  "resource.create": {"queryFields":[],"schema":{}},
  "resource.deactivate": {"queryFields":[],"schema":null},
  "resource.list": {"queryFields":["cursor","limit","serviceOfferingId"],"schema":{}},
  "resource.read": {"queryFields":["serviceOfferingId"],"schema":{}},
  "resource.update": {"queryFields":[],"schema":{}},
  "resourcePool.create": {"queryFields":[],"schema":{}},
  "resourcePool.deactivate": {"queryFields":[],"schema":null},
  "resourcePool.list": {"queryFields":["cursor","limit","serviceOfferingId"],"schema":{}},
  "resourcePool.read": {"queryFields":["serviceOfferingId"],"schema":{}},
  "resourcePool.update": {"queryFields":[],"schema":{}},
  "schedule.read": {"queryFields":[],"schema":{}},
  "schedule.replace": {"queryFields":[],"schema":{}},
  "scope.create": {"queryFields":[],"schema":{}},
  "scope.deactivate": {"queryFields":[],"schema":null},
  "scope.list": {"queryFields":["cursor","limit","serviceOfferingId"],"schema":{}},
  "scope.move": {"queryFields":[],"schema":{}},
  "scope.read": {"queryFields":["serviceOfferingId"],"schema":{}},
  "scope.update": {"queryFields":[],"schema":{}},
  "service.create": {"queryFields":[],"schema":{}},
  "service.deactivate": {"queryFields":[],"schema":null},
  "service.list": {"queryFields":["cursor","limit","serviceOfferingId"],"schema":{}},
  "service.read": {"queryFields":["serviceOfferingId"],"schema":{}},
  "service.update": {"queryFields":[],"schema":{}},
  "serviceOffering.create": {"queryFields":[],"schema":{}},
  "serviceOffering.deactivate": {"queryFields":[],"schema":null},
  "serviceOffering.list": {"queryFields":["cursor","limit","serviceOfferingId"],"schema":{}},
  "serviceOffering.read": {"queryFields":["serviceOfferingId"],"schema":{}},
  "serviceOffering.update": {"queryFields":[],"schema":{}},
  "signingKey.list": {"queryFields":["cursor","limit","serviceOfferingId"],"schema":{}},
  "signingKey.revoke": {"queryFields":[],"schema":null},
  "signingKey.rotate": {"queryFields":[],"schema":{}},
  "systemOrganization.create": {"queryFields":[],"schema":{}},
  "systemOrganization.deactivate": {"queryFields":[],"schema":null},
  "systemOrganization.list": {"queryFields":["cursor","limit","serviceOfferingId"],"schema":{}},
  "systemOrganization.read": {"queryFields":["serviceOfferingId"],"schema":{}},
  "systemOrganization.update": {"queryFields":[],"schema":{}},
  "user.create": {"queryFields":[],"schema":{}},
  "user.list": {"queryFields":["cursor","limit","serviceOfferingId"],"schema":{}},
  "waitlist.accept": {"queryFields":[],"schema":{}},
  "waitlist.join": {"queryFields":[],"schema":{}},
  "waitlist.leave": {"queryFields":[],"schema":null},
  "waitlist.listManaged": {"queryFields":["cursor","limit","serviceOfferingId"],"schema":{}},
  "waitlist.promote": {"queryFields":[],"schema":{}},
  "waitlist.readOwn": {"queryFields":["serviceOfferingId"],"schema":{}},
  "webhookSubscription.create": {"queryFields":[],"schema":{"type":"object","additionalProperties":false,"required":["resource","secret"],"properties":{"resource":{"type":"object","additionalProperties":false,"required":["organizationId","subscriptionId","endpointUrl","eventTypes","state","signingVersion","previousSigningValidUntil","createdAt","updatedAt","disabledAt"],"properties":{"organizationId":{"type":"string","minLength":1},"subscriptionId":{"type":"string","minLength":1},"endpointUrl":{"type":"string","format":"uri","maxLength":2048},"eventTypes":{"type":"array","items":{"type":"string"}},"state":{"type":"string","enum":["ACTIVE","DISABLED"]},"signingVersion":{"type":"integer","minimum":1},"previousSigningValidUntil":{"type":["string","null"],"format":"date-time"},"createdAt":{"type":"string","format":"date-time"},"updatedAt":{"type":"string","format":"date-time"},"disabledAt":{"type":["string","null"],"format":"date-time"}}},"secret":{"type":"string","minLength":1,"maxLength":4096}}}},
  "webhookSubscription.disable": {"queryFields":[],"schema":null},
  "webhookSubscription.inspect": {"queryFields":["serviceOfferingId"],"schema":{}},
  "webhookSubscription.read": {"queryFields":["serviceOfferingId"],"schema":{}},
  "webhookSubscription.rotate": {"queryFields":[],"schema":{"type":"object","additionalProperties":false,"required":["resource","secret"],"properties":{"resource":{"type":"object","additionalProperties":false,"required":["organizationId","subscriptionId","endpointUrl","eventTypes","state","signingVersion","previousSigningValidUntil","createdAt","updatedAt","disabledAt"],"properties":{"organizationId":{"type":"string","minLength":1},"subscriptionId":{"type":"string","minLength":1},"endpointUrl":{"type":"string","format":"uri","maxLength":2048},"eventTypes":{"type":"array","items":{"type":"string"}},"state":{"type":"string","enum":["ACTIVE","DISABLED"]},"signingVersion":{"type":"integer","minimum":1},"previousSigningValidUntil":{"type":["string","null"],"format":"date-time"},"createdAt":{"type":"string","format":"date-time"},"updatedAt":{"type":"string","format":"date-time"},"disabledAt":{"type":["string","null"],"format":"date-time"}}},"secret":{"type":"string","minLength":1,"maxLength":4096}}}},
  "webhookSubscription.test": {"queryFields":[],"schema":{}},
  "webhookSubscription.update": {"queryFields":[],"schema":{}},
};

function validResponse(schema: ResponseSchema, value: unknown): boolean {
  if (schema.$ref !== undefined) {
    const target = responseSchemas[schema.$ref.split("/").at(-1) ?? ""];
    return target !== undefined && validResponse(target, value);
  }
  if (schema.oneOf !== undefined) {
    return schema.oneOf.filter((candidate) => validResponse(candidate, value)).length === 1;
  }
  if (schema.enum !== undefined && !schema.enum.some((candidate) => candidate === value)) return false;
  if (typeof schema.type === "object") {
    return schema.type.some((type) => validResponse({ ...schema, type }, value));
  }
  if (schema.type === "null") return value === null;
  if (schema.type === "boolean") return typeof value === "boolean";
  if (schema.type === "string") {
    if (typeof value !== "string") return false;
    const length = Array.from(value).length;
    return (schema.minLength === undefined || length >= schema.minLength)
      && (schema.maxLength === undefined || length <= schema.maxLength);
  }
  if (schema.type === "integer" || schema.type === "number") {
    return typeof value === "number" && Number.isFinite(value)
      && (schema.type !== "integer" || Number.isSafeInteger(value))
      && (schema.minimum === undefined || value >= schema.minimum)
      && (schema.maximum === undefined || value <= schema.maximum);
  }
  if (schema.type === "array") {
    const items = schema.items;
    return Array.isArray(value) && (items === undefined || value.every((item) => validResponse(items, item)));
  }
  if (schema.type === "object") {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const fields = schema.properties ?? {};
    return (schema.required ?? []).every((name) => Object.hasOwn(value, name))
      && Object.entries(value).every(([name, field]) => {
        if (Object.hasOwn(fields, name)) return validResponse(fields[name]!, field);
        return typeof schema.additionalProperties === "object"
          ? validResponse(schema.additionalProperties, field)
          : schema.additionalProperties !== false;
      });
  }
  return schema.type === undefined && value !== undefined;
}

async function jsonResponse(response: Response): Promise<unknown> {
  const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "application/json") return undefined;
  return response.json().catch(() => undefined);
}

function apiErrorBody(value: unknown): ApiErrorBody | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return;
  const body = value as Record<string, unknown>;
  if (
    typeof body.code !== "string"
    || typeof body.message !== "string"
    || typeof body.requestId !== "string"
    || (body.details !== undefined && (typeof body.details !== "object" || body.details === null || Array.isArray(body.details)))
  ) return;
  return {
    code: body.code,
    message: body.message,
    requestId: body.requestId,
    ...(body.details === undefined
      ? {}
      : { details: body.details as Readonly<Record<string, unknown>> }),
  };
}

function baseUrl(value: string) {
  const parsed = new URL(value);
  if (
    (parsed.protocol !== "https:" && parsed.protocol !== "http:")
    || parsed.username !== ""
    || parsed.password !== ""
    || parsed.href !== parsed.origin + parsed.pathname
  ) {
    throw new TypeError("Reserbase client base URL is invalid.");
  }
  return parsed.href.replace(/\/+$/, "");
}

export class ReserbaseClient {
  readonly #baseUrl: string;
  readonly #fetch: typeof globalThis.fetch;
  readonly #headers: Readonly<Record<string, string>>;
  readonly #credentials: RequestCredentials;

  constructor(config: ReserbaseClientConfig) {
    this.#baseUrl = baseUrl(config.baseUrl);
    this.#fetch = config.fetch ?? globalThis.fetch.bind(globalThis);
    this.#headers = Object.freeze({ ...(config.headers ?? {}) });
    this.#credentials = config.credentials ?? "same-origin";
  }

  #requestHeaders(overrides?: Readonly<Record<string, string>>): Headers {
    const headers = new Headers({ accept: "application/json" });
    for (const [name, value] of Object.entries(this.#headers)) headers.set(name, value);
    for (const [name, value] of Object.entries(overrides ?? {})) headers.set(name, value);
    return headers;
  }

  async #diagnostic(
    path: string,
    schemas: Readonly<Record<string, ResponseSchema | null>>,
    input: DiagnosticInput,
  ): Promise<{ readonly status: number; readonly body: unknown }> {
    const response = await this.#fetch(new Request(new URL(`${this.#baseUrl}${path}`), {
      headers: this.#requestHeaders(input.headers),
      credentials: this.#credentials,
      redirect: "error",
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    }));
    const schema = schemas[response.status];
    if (schema === null && !response.redirected && await response.text() === "") {
      return { status: response.status, body: undefined };
    }
    const body = schema === null ? undefined : await jsonResponse(response);
    if (schema != null && !response.redirected && validResponse(schema, body)) {
      return { status: response.status, body };
    }
    throw new ReserbaseApiError(response.status, apiErrorBody(body) ?? {
      code: "INVALID_API_ERROR",
      message: "The server returned an invalid diagnostic response.",
      requestId: response.headers.get("x-request-id") ?? "unknown",
    });
  }

  async invoke(
    operationId: CoreOperationId,
    input: OperationInput = {},
  ): Promise<JsonValue | undefined> {
    const operation = operationsById.get(operationId);
    if (operation === undefined) throw new TypeError("Core operation is invalid.");
    const contract = applicationContracts[operationId];
    const path = operation.path.replace(/\{([^}]+)\}/g, (_, key: string) => {
      const value = input.path?.[key];
      if (typeof value !== "string" || value.length === 0) {
        throw new TypeError(`Path field ${key} is required.`);
      }
      if (value === "." || value === ".." || value.includes("/") || value.includes("\\")) {
        throw new TypeError(`Path field ${key} cannot be represented as a URL segment.`);
      }
      return encodeURIComponent(value);
    });
    const url = new URL(`${this.#baseUrl}${path}`);
    for (const [key, value] of Object.entries(input.query ?? {})) {
      if (value !== undefined && value !== null) {
        if (!contract.queryFields.includes(key)
          || (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean")
          || (typeof value === "number" && !Number.isFinite(value))) {
          throw new TypeError(`Query field ${key} is invalid for this operation.`);
        }
        url.searchParams.set(key, String(value));
      }
    }
    for (const key of contract.requiredQueryFields ?? []) {
      if (!url.searchParams.get(key)) {
        throw new TypeError(`Query field ${key} is required.`);
      }
    }
    const headers = this.#requestHeaders(input.headers);
    if (input.organizationId !== undefined) {
      headers.set("x-organization-id", input.organizationId);
    }
    if (input.idempotencyKey !== undefined) {
      headers.set("idempotency-key", input.idempotencyKey);
    }
    if (input.body !== undefined) headers.set("content-type", "application/json");
    const response = await this.#fetch(new Request(url, {
      method: operation.method,
      headers,
      credentials: this.#credentials,
      redirect: "error",
      ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    }));
    const decoded = response.status === 204 ? undefined : await jsonResponse(response);
    if (!response.ok) {
      const body = apiErrorBody(decoded) ?? {
        code: "INVALID_API_ERROR",
        message: "The server returned an invalid error response.",
        requestId: response.headers.get("x-request-id") ?? "unknown",
      };
      throw new ReserbaseApiError(response.status, body);
    }
    if (response.redirected || (contract.schema === null
      ? response.status !== 204
      : !validResponse(contract.schema, decoded))) {
      throw new ReserbaseApiError(response.status, {
        code: "INVALID_API_RESPONSE",
        message: "The server returned an invalid operation response.",
        requestId: response.headers.get("x-request-id") ?? "unknown",
      });
    }
    return decoded as JsonValue | undefined;
  }

  apiCredentialCreate(input: OneTimeSecretOperationInput = {}) {
    return this.invoke("apiCredential.create", input) as unknown as Promise<OneTimeSecretIssuance<ApiCredentialResource, string>>;
  }

  apiCredentialList(input: OperationInput = {}) {
    return this.invoke("apiCredential.list", input);
  }

  apiCredentialRevoke(input: OperationInput = {}) {
    return this.invoke("apiCredential.revoke", input);
  }

  applicationPasswordCreate(input: OneTimeSecretOperationInput = {}) {
    return this.invoke("applicationPassword.create", input) as unknown as Promise<OneTimeSecretIssuance<ApplicationPasswordResource, string>>;
  }

  applicationPasswordList(input: OperationInput = {}) {
    return this.invoke("applicationPassword.list", input);
  }

  applicationPasswordRevoke(input: OperationInput = {}) {
    return this.invoke("applicationPassword.revoke", input);
  }

  auditList(input: OperationInput = {}) {
    return this.invoke("audit.list", input);
  }

  auditRead(input: OperationInput = {}) {
    return this.invoke("audit.read", input);
  }

  authSessionList(input: OperationInput = {}) {
    return this.invoke("authSession.list", input);
  }

  authSessionRevoke(input: OperationInput = {}) {
    return this.invoke("authSession.revoke", input);
  }

  availabilityRead(input: AvailabilityReadInput) {
    return this.invoke("availability.read", input);
  }

  bookingApprove(input: OperationInput = {}) {
    return this.invoke("booking.approve", input);
  }

  bookingAssign(input: OperationInput = {}) {
    return this.invoke("booking.assign", input);
  }

  bookingCancel(input: OperationInput = {}) {
    return this.invoke("booking.cancel", input);
  }

  bookingChangePartySize(input: OperationInput = {}) {
    return this.invoke("booking.changePartySize", input);
  }

  bookingComplete(input: OperationInput = {}) {
    return this.invoke("booking.complete", input);
  }

  bookingConfirmHold(input: OperationInput = {}) {
    return this.invoke("booking.confirmHold", input);
  }

  bookingCreate(input: BookingCreateInput = {}) {
    return this.invoke("booking.create", input);
  }

  bookingList(input: OperationInput = {}) {
    return this.invoke("booking.list", input);
  }

  bookingMarkNoShow(input: OperationInput = {}) {
    return this.invoke("booking.markNoShow", input);
  }

  bookingRead(input: OperationInput = {}) {
    return this.invoke("booking.read", input);
  }

  bookingReassign(input: OperationInput = {}) {
    return this.invoke("booking.reassign", input);
  }

  bookingReject(input: OperationInput = {}) {
    return this.invoke("booking.reject", input);
  }

  bookingReschedule(input: OperationInput = {}) {
    return this.invoke("booking.reschedule", input);
  }

  bookingSeriesCreate(input: OperationInput = {}) {
    return this.invoke("bookingSeries.create", input);
  }

  bookingSeriesEditOccurrence(input: OperationInput = {}) {
    return this.invoke("bookingSeries.editOccurrence", input);
  }

  bookingSeriesEditWhole(input: OperationInput = {}) {
    return this.invoke("bookingSeries.editWhole", input);
  }

  bookingSeriesRead(input: OperationInput = {}) {
    return this.invoke("bookingSeries.read", input);
  }

  bookingSeriesSplitForward(input: OperationInput = {}) {
    return this.invoke("bookingSeries.splitForward", input);
  }

  deadLetterList(input: OperationInput = {}) {
    return this.invoke("deadLetter.list", input);
  }

  deadLetterRead(input: OperationInput = {}) {
    return this.invoke("deadLetter.read", input);
  }

  deadLetterReplay(input: OperationInput = {}) {
    return this.invoke("deadLetter.replay", input);
  }

  externalIdentityLink(input: OperationInput = {}) {
    return this.invoke("externalIdentity.link", input);
  }

  externalIdentityList(input: OperationInput = {}) {
    return this.invoke("externalIdentity.list", input);
  }

  externalIdentityRevoke(input: OperationInput = {}) {
    return this.invoke("externalIdentity.revoke", input);
  }

  membershipCreate(input: OperationInput = {}) {
    return this.invoke("membership.create", input);
  }

  membershipDeactivate(input: OperationInput = {}) {
    return this.invoke("membership.deactivate", input);
  }

  membershipList(input: OperationInput = {}) {
    return this.invoke("membership.list", input);
  }

  membershipRead(input: OperationInput = {}) {
    return this.invoke("membership.read", input);
  }

  membershipUpdate(input: OperationInput = {}) {
    return this.invoke("membership.update", input);
  }

  multiFactorRead(input: OperationInput = {}) {
    return this.invoke("multiFactor.read", input);
  }

  multiFactorReset(input: OperationInput = {}) {
    return this.invoke("multiFactor.reset", input);
  }

  notificationTemplateDisable(input: OperationInput = {}) {
    return this.invoke("notificationTemplate.disable", input);
  }

  notificationTemplateList(input: OperationInput = {}) {
    return this.invoke("notificationTemplate.list", input);
  }

  notificationTemplatePut(input: OperationInput = {}) {
    return this.invoke("notificationTemplate.put", input);
  }

  notificationTemplateRead(input: OperationInput = {}) {
    return this.invoke("notificationTemplate.read", input);
  }

  oauthClientCreate(input: OneTimeSecretOperationInput = {}) {
    return this.invoke("oauthClient.create", input) as unknown as Promise<OneTimeSecretIssuance<OAuthClientResource, string | null>>;
  }

  oauthClientList(input: OperationInput = {}) {
    return this.invoke("oauthClient.list", input);
  }

  oauthClientRevoke(input: OperationInput = {}) {
    return this.invoke("oauthClient.revoke", input);
  }

  occurrenceCreate(input: OperationInput = {}) {
    return this.invoke("occurrence.create", input);
  }

  occurrenceDeactivate(input: OperationInput = {}) {
    return this.invoke("occurrence.deactivate", input);
  }

  occurrenceList(input: OperationInput = {}) {
    return this.invoke("occurrence.list", input);
  }

  occurrenceRead(input: OperationInput = {}) {
    return this.invoke("occurrence.read", input);
  }

  occurrenceUpdate(input: OperationInput = {}) {
    return this.invoke("occurrence.update", input);
  }

  organizationRead(input: OperationInput = {}) {
    return this.invoke("organization.read", input);
  }

  organizationUpdate(input: OperationInput = {}) {
    return this.invoke("organization.update", input);
  }

  paymentIntentCancel(input: OperationInput = {}) {
    return this.invoke("paymentIntent.cancel", input);
  }

  paymentIntentCreate(input: OperationInput = {}) {
    return this.invoke("paymentIntent.create", input);
  }

  paymentIntentReconcile(input: OperationInput = {}) {
    return this.invoke("paymentIntent.reconcile", input);
  }

  policyPutOverride(input: OperationInput = {}) {
    return this.invoke("policy.putOverride", input);
  }

  policyReadResolved(input: OperationInput = {}) {
    return this.invoke("policy.readResolved", input);
  }

  policyRemoveOverride(input: OperationInput = {}) {
    return this.invoke("policy.removeOverride", input);
  }

  providerStateList(input: OperationInput = {}) {
    return this.invoke("providerState.list", input);
  }

  refundIntentCreateFull(input: OperationInput = {}) {
    return this.invoke("refundIntent.createFull", input);
  }

  refundIntentCreatePartial(input: OperationInput = {}) {
    return this.invoke("refundIntent.createPartial", input);
  }

  refundIntentReconcile(input: OperationInput = {}) {
    return this.invoke("refundIntent.reconcile", input);
  }

  resourceCreate(input: OperationInput = {}) {
    return this.invoke("resource.create", input);
  }

  resourceDeactivate(input: OperationInput = {}) {
    return this.invoke("resource.deactivate", input);
  }

  resourceList(input: OperationInput = {}) {
    return this.invoke("resource.list", input);
  }

  resourceRead(input: OperationInput = {}) {
    return this.invoke("resource.read", input);
  }

  resourceUpdate(input: OperationInput = {}) {
    return this.invoke("resource.update", input);
  }

  resourcePoolCreate(input: OperationInput = {}) {
    return this.invoke("resourcePool.create", input);
  }

  resourcePoolDeactivate(input: OperationInput = {}) {
    return this.invoke("resourcePool.deactivate", input);
  }

  resourcePoolList(input: OperationInput = {}) {
    return this.invoke("resourcePool.list", input);
  }

  resourcePoolRead(input: OperationInput = {}) {
    return this.invoke("resourcePool.read", input);
  }

  resourcePoolUpdate(input: OperationInput = {}) {
    return this.invoke("resourcePool.update", input);
  }

  scheduleRead(input: OperationInput = {}) {
    return this.invoke("schedule.read", input);
  }

  scheduleReplace(input: OperationInput = {}) {
    return this.invoke("schedule.replace", input);
  }

  scopeCreate(input: OperationInput = {}) {
    return this.invoke("scope.create", input);
  }

  scopeDeactivate(input: OperationInput = {}) {
    return this.invoke("scope.deactivate", input);
  }

  scopeList(input: OperationInput = {}) {
    return this.invoke("scope.list", input);
  }

  scopeMove(input: OperationInput = {}) {
    return this.invoke("scope.move", input);
  }

  scopeRead(input: OperationInput = {}) {
    return this.invoke("scope.read", input);
  }

  scopeUpdate(input: OperationInput = {}) {
    return this.invoke("scope.update", input);
  }

  serviceCreate(input: OperationInput = {}) {
    return this.invoke("service.create", input);
  }

  serviceDeactivate(input: OperationInput = {}) {
    return this.invoke("service.deactivate", input);
  }

  serviceList(input: OperationInput = {}) {
    return this.invoke("service.list", input);
  }

  serviceRead(input: OperationInput = {}) {
    return this.invoke("service.read", input);
  }

  serviceUpdate(input: OperationInput = {}) {
    return this.invoke("service.update", input);
  }

  serviceOfferingCreate(input: OperationInput = {}) {
    return this.invoke("serviceOffering.create", input);
  }

  serviceOfferingDeactivate(input: OperationInput = {}) {
    return this.invoke("serviceOffering.deactivate", input);
  }

  serviceOfferingList(input: OperationInput = {}) {
    return this.invoke("serviceOffering.list", input);
  }

  serviceOfferingRead(input: OperationInput = {}) {
    return this.invoke("serviceOffering.read", input);
  }

  serviceOfferingUpdate(input: OperationInput = {}) {
    return this.invoke("serviceOffering.update", input);
  }

  signingKeyList(input: OperationInput = {}) {
    return this.invoke("signingKey.list", input);
  }

  signingKeyRevoke(input: OperationInput = {}) {
    return this.invoke("signingKey.revoke", input);
  }

  signingKeyRotate(input: OperationInput = {}) {
    return this.invoke("signingKey.rotate", input);
  }

  systemOrganizationCreate(input: OperationInput = {}) {
    return this.invoke("systemOrganization.create", input);
  }

  systemOrganizationDeactivate(input: OperationInput = {}) {
    return this.invoke("systemOrganization.deactivate", input);
  }

  systemOrganizationList(input: OperationInput = {}) {
    return this.invoke("systemOrganization.list", input);
  }

  systemOrganizationRead(input: OperationInput = {}) {
    return this.invoke("systemOrganization.read", input);
  }

  systemOrganizationUpdate(input: OperationInput = {}) {
    return this.invoke("systemOrganization.update", input);
  }

  userCreate(input: OperationInput = {}) {
    return this.invoke("user.create", input);
  }

  userList(input: OperationInput = {}) {
    return this.invoke("user.list", input);
  }

  waitlistAccept(input: OperationInput = {}) {
    return this.invoke("waitlist.accept", input);
  }

  waitlistJoin(input: OperationInput = {}) {
    return this.invoke("waitlist.join", input);
  }

  waitlistLeave(input: OperationInput = {}) {
    return this.invoke("waitlist.leave", input);
  }

  waitlistListManaged(input: OperationInput = {}) {
    return this.invoke("waitlist.listManaged", input);
  }

  waitlistPromote(input: OperationInput = {}) {
    return this.invoke("waitlist.promote", input);
  }

  waitlistReadOwn(input: OperationInput = {}) {
    return this.invoke("waitlist.readOwn", input);
  }

  webhookSubscriptionCreate(input: OneTimeSecretOperationInput = {}) {
    return this.invoke("webhookSubscription.create", input) as unknown as Promise<OneTimeSecretIssuance<WebhookSubscriptionResource, string>>;
  }

  webhookSubscriptionDisable(input: OperationInput = {}) {
    return this.invoke("webhookSubscription.disable", input);
  }

  webhookSubscriptionInspect(input: OperationInput = {}) {
    return this.invoke("webhookSubscription.inspect", input);
  }

  webhookSubscriptionRead(input: OperationInput = {}) {
    return this.invoke("webhookSubscription.read", input);
  }

  webhookSubscriptionRotate(input: OneTimeSecretOperationInput = {}) {
    return this.invoke("webhookSubscription.rotate", input) as unknown as Promise<OneTimeSecretIssuance<WebhookSubscriptionResource, string>>;
  }

  webhookSubscriptionTest(input: OperationInput = {}) {
    return this.invoke("webhookSubscription.test", input);
  }

  webhookSubscriptionUpdate(input: OperationInput = {}) {
    return this.invoke("webhookSubscription.update", input);
  }

  diagnosticsLiveness(input: DiagnosticInput = {}) {
    return this.#diagnostic(
      "/liveness",
      {
        "200": {
          "$ref": "#/components/schemas/OperationalProbe"
        }
      },
      input,
    ) as Promise<{ readonly status: 200; readonly body: OperationalProbe }>;
  }

  diagnosticsMigrations(input: DiagnosticInput = {}) {
    return this.#diagnostic(
      "/migrations",
      {
        "200": {
          "$ref": "#/components/schemas/OperationalMigrationCurrent"
        },
        "404": null,
        "503": {
          "oneOf": [
            {
              "$ref": "#/components/schemas/OperationalMigrationPending"
            },
            {
              "$ref": "#/components/schemas/OperationalMigrationUnavailable"
            }
          ]
        }
      },
      input,
    ) as Promise<{ readonly status: 200; readonly body: OperationalMigrationCurrent } | { readonly status: 404; readonly body: undefined } | { readonly status: 503; readonly body: OperationalMigrationPending | OperationalMigrationUnavailable }>;
  }

  diagnosticsReadiness(input: DiagnosticInput = {}) {
    return this.#diagnostic(
      "/readiness",
      {
        "200": {
          "$ref": "#/components/schemas/OperationalProbe"
        },
        "404": null,
        "503": {
          "$ref": "#/components/schemas/OperationalProbe"
        }
      },
      input,
    ) as Promise<{ readonly status: 200; readonly body: OperationalProbe } | { readonly status: 404; readonly body: undefined } | { readonly status: 503; readonly body: OperationalProbe }>;
  }
}

export function createReserbaseClient(config: ReserbaseClientConfig) {
  return new ReserbaseClient(config);
}
