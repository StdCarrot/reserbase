export type JsonPrimitive = null | boolean | number | string;
export type JsonValue = JsonPrimitive | JsonObject | readonly JsonValue[];
export interface JsonObject { readonly [key: string]: JsonValue | undefined }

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
    path: "/credentials/api"
  },
  {
    operationId: "apiCredential.list",
    method: "GET",
    path: "/credentials/api"
  },
  {
    operationId: "apiCredential.revoke",
    method: "DELETE",
    path: "/credentials/api/{credentialId}"
  },
  {
    operationId: "applicationPassword.create",
    method: "POST",
    path: "/credentials/caldav"
  },
  {
    operationId: "applicationPassword.list",
    method: "GET",
    path: "/credentials/caldav"
  },
  {
    operationId: "applicationPassword.revoke",
    method: "DELETE",
    path: "/credentials/caldav/{applicationPasswordId}"
  },
  {
    operationId: "audit.list",
    method: "GET",
    path: "/audit"
  },
  {
    operationId: "audit.read",
    method: "GET",
    path: "/audit/{auditEntryId}"
  },
  {
    operationId: "authSession.list",
    method: "GET",
    path: "/system/auth-sessions"
  },
  {
    operationId: "authSession.revoke",
    method: "DELETE",
    path: "/system/auth-sessions/{sessionId}"
  },
  {
    operationId: "availability.read",
    method: "GET",
    path: "/availability"
  },
  {
    operationId: "booking.approve",
    method: "POST",
    path: "/bookings/{bookingId}/approve"
  },
  {
    operationId: "booking.assign",
    method: "POST",
    path: "/bookings/{bookingId}/assign"
  },
  {
    operationId: "booking.cancel",
    method: "POST",
    path: "/bookings/{bookingId}/cancel"
  },
  {
    operationId: "booking.changePartySize",
    method: "POST",
    path: "/bookings/{bookingId}/party-size"
  },
  {
    operationId: "booking.complete",
    method: "POST",
    path: "/bookings/{bookingId}/complete"
  },
  {
    operationId: "booking.create",
    method: "POST",
    path: "/bookings"
  },
  {
    operationId: "booking.list",
    method: "GET",
    path: "/bookings"
  },
  {
    operationId: "booking.markNoShow",
    method: "POST",
    path: "/bookings/{bookingId}/no-show"
  },
  {
    operationId: "booking.read",
    method: "GET",
    path: "/bookings/{bookingId}"
  },
  {
    operationId: "booking.reassign",
    method: "POST",
    path: "/bookings/{bookingId}/reassign"
  },
  {
    operationId: "booking.reject",
    method: "POST",
    path: "/bookings/{bookingId}/reject"
  },
  {
    operationId: "booking.reschedule",
    method: "POST",
    path: "/bookings/{bookingId}/reschedule"
  },
  {
    operationId: "bookingSeries.create",
    method: "POST",
    path: "/booking-series"
  },
  {
    operationId: "bookingSeries.editOccurrence",
    method: "POST",
    path: "/booking-series/{bookingSeriesId}/occurrence"
  },
  {
    operationId: "bookingSeries.editWhole",
    method: "POST",
    path: "/booking-series/{bookingSeriesId}/whole"
  },
  {
    operationId: "bookingSeries.read",
    method: "GET",
    path: "/booking-series/{bookingSeriesId}"
  },
  {
    operationId: "bookingSeries.splitForward",
    method: "POST",
    path: "/booking-series/{bookingSeriesId}/split-forward"
  },
  {
    operationId: "externalIdentity.link",
    method: "POST",
    path: "/system/external-identities"
  },
  {
    operationId: "externalIdentity.list",
    method: "GET",
    path: "/system/external-identities"
  },
  {
    operationId: "externalIdentity.revoke",
    method: "DELETE",
    path: "/system/external-identities/{externalIdentityId}"
  },
  {
    operationId: "membership.create",
    method: "POST",
    path: "/memberships"
  },
  {
    operationId: "membership.deactivate",
    method: "DELETE",
    path: "/memberships/{membershipId}"
  },
  {
    operationId: "membership.list",
    method: "GET",
    path: "/memberships"
  },
  {
    operationId: "membership.read",
    method: "GET",
    path: "/memberships/{membershipId}"
  },
  {
    operationId: "membership.update",
    method: "PATCH",
    path: "/memberships/{membershipId}"
  },
  {
    operationId: "multiFactor.read",
    method: "GET",
    path: "/system/users/{principalId}/multi-factor"
  },
  {
    operationId: "multiFactor.reset",
    method: "DELETE",
    path: "/system/users/{principalId}/multi-factor"
  },
  {
    operationId: "oauthClient.create",
    method: "POST",
    path: "/system/oauth-clients"
  },
  {
    operationId: "oauthClient.list",
    method: "GET",
    path: "/system/oauth-clients"
  },
  {
    operationId: "oauthClient.revoke",
    method: "DELETE",
    path: "/system/oauth-clients/{clientId}"
  },
  {
    operationId: "occurrence.create",
    method: "POST",
    path: "/occurrences"
  },
  {
    operationId: "occurrence.deactivate",
    method: "DELETE",
    path: "/occurrences/{occurrenceId}"
  },
  {
    operationId: "occurrence.list",
    method: "GET",
    path: "/occurrences"
  },
  {
    operationId: "occurrence.read",
    method: "GET",
    path: "/occurrences/{occurrenceId}"
  },
  {
    operationId: "occurrence.update",
    method: "PATCH",
    path: "/occurrences/{occurrenceId}"
  },
  {
    operationId: "organization.read",
    method: "GET",
    path: "/organization"
  },
  {
    operationId: "organization.update",
    method: "PATCH",
    path: "/organization"
  },
  {
    operationId: "policy.putOverride",
    method: "PUT",
    path: "/policies/override"
  },
  {
    operationId: "policy.readResolved",
    method: "GET",
    path: "/policies/resolved"
  },
  {
    operationId: "policy.removeOverride",
    method: "POST",
    path: "/policies/override/remove"
  },
  {
    operationId: "resource.create",
    method: "POST",
    path: "/resources"
  },
  {
    operationId: "resource.deactivate",
    method: "DELETE",
    path: "/resources/{resourceId}"
  },
  {
    operationId: "resource.list",
    method: "GET",
    path: "/resources"
  },
  {
    operationId: "resource.read",
    method: "GET",
    path: "/resources/{resourceId}"
  },
  {
    operationId: "resource.update",
    method: "PATCH",
    path: "/resources/{resourceId}"
  },
  {
    operationId: "resourcePool.create",
    method: "POST",
    path: "/resource-pools"
  },
  {
    operationId: "resourcePool.deactivate",
    method: "DELETE",
    path: "/resource-pools/{resourcePoolId}"
  },
  {
    operationId: "resourcePool.list",
    method: "GET",
    path: "/resource-pools"
  },
  {
    operationId: "resourcePool.read",
    method: "GET",
    path: "/resource-pools/{resourcePoolId}"
  },
  {
    operationId: "resourcePool.update",
    method: "PATCH",
    path: "/resource-pools/{resourcePoolId}"
  },
  {
    operationId: "schedule.read",
    method: "GET",
    path: "/schedules/{ownerKind}/{ownerId}"
  },
  {
    operationId: "schedule.replace",
    method: "PUT",
    path: "/schedules/{ownerKind}/{ownerId}"
  },
  {
    operationId: "scope.create",
    method: "POST",
    path: "/scopes"
  },
  {
    operationId: "scope.deactivate",
    method: "DELETE",
    path: "/scopes/{scopeNodeId}"
  },
  {
    operationId: "scope.list",
    method: "GET",
    path: "/scopes"
  },
  {
    operationId: "scope.move",
    method: "POST",
    path: "/scopes/{scopeNodeId}/move"
  },
  {
    operationId: "scope.read",
    method: "GET",
    path: "/scopes/{scopeNodeId}"
  },
  {
    operationId: "scope.update",
    method: "PATCH",
    path: "/scopes/{scopeNodeId}"
  },
  {
    operationId: "service.create",
    method: "POST",
    path: "/services"
  },
  {
    operationId: "service.deactivate",
    method: "DELETE",
    path: "/services/{serviceId}"
  },
  {
    operationId: "service.list",
    method: "GET",
    path: "/services"
  },
  {
    operationId: "service.read",
    method: "GET",
    path: "/services/{serviceId}"
  },
  {
    operationId: "service.update",
    method: "PATCH",
    path: "/services/{serviceId}"
  },
  {
    operationId: "serviceOffering.create",
    method: "POST",
    path: "/service-offerings"
  },
  {
    operationId: "serviceOffering.deactivate",
    method: "DELETE",
    path: "/service-offerings/{serviceOfferingId}"
  },
  {
    operationId: "serviceOffering.list",
    method: "GET",
    path: "/service-offerings"
  },
  {
    operationId: "serviceOffering.read",
    method: "GET",
    path: "/service-offerings/{serviceOfferingId}"
  },
  {
    operationId: "serviceOffering.update",
    method: "PATCH",
    path: "/service-offerings/{serviceOfferingId}"
  },
  {
    operationId: "signingKey.list",
    method: "GET",
    path: "/system/signing-keys"
  },
  {
    operationId: "signingKey.revoke",
    method: "DELETE",
    path: "/system/signing-keys/{keyId}"
  },
  {
    operationId: "signingKey.rotate",
    method: "POST",
    path: "/system/signing-keys/rotate"
  },
  {
    operationId: "systemOrganization.create",
    method: "POST",
    path: "/system/organizations"
  },
  {
    operationId: "systemOrganization.deactivate",
    method: "DELETE",
    path: "/system/organizations/{organizationId}"
  },
  {
    operationId: "systemOrganization.list",
    method: "GET",
    path: "/system/organizations"
  },
  {
    operationId: "systemOrganization.read",
    method: "GET",
    path: "/system/organizations/{organizationId}"
  },
  {
    operationId: "systemOrganization.update",
    method: "PATCH",
    path: "/system/organizations/{organizationId}"
  },
  {
    operationId: "user.create",
    method: "POST",
    path: "/system/users"
  },
  {
    operationId: "user.list",
    method: "GET",
    path: "/system/users"
  },
  {
    operationId: "waitlist.join",
    method: "POST",
    path: "/waitlist"
  },
  {
    operationId: "waitlist.leave",
    method: "DELETE",
    path: "/waitlist/{waitlistEntryId}"
  },
  {
    operationId: "waitlist.listManaged",
    method: "GET",
    path: "/waitlist/managed"
  },
  {
    operationId: "waitlist.readOwn",
    method: "GET",
    path: "/waitlist/{waitlistEntryId}"
  }
].map((operation) => (
  Object.freeze(operation)
))) as readonly Readonly<{
  operationId: string;
  method: string;
  path: string;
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
  | "policy.putOverride"
  | "policy.readResolved"
  | "policy.removeOverride"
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
  | "waitlist.join"
  | "waitlist.leave"
  | "waitlist.listManaged"
  | "waitlist.readOwn";

export interface OperationInput {
  readonly path?: Readonly<Record<string, string>>;
  readonly query?: Readonly<Record<string, string | number | boolean | null | undefined>>;
  readonly body?: JsonObject;
  readonly organizationId?: string;
  readonly idempotencyKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export interface ReserbaseClientConfig {
  readonly baseUrl: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly headers?: Readonly<Record<string, string>>;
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

function apiErrorBody(value: unknown): ApiErrorBody | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return;
  const body = value as Record<string, unknown>;
  if (
    typeof body.code !== "string"
    || typeof body.message !== "string"
    || typeof body.requestId !== "string"
    || (body.details !== undefined && (typeof body.details !== "object" || body.details === null))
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
    || parsed.search !== ""
    || parsed.hash !== ""
  ) {
    throw new TypeError("Reserbase client base URL is invalid.");
  }
  return value.replace(/\/+$/, "");
}

export class ReserbaseClient {
  readonly #baseUrl: string;
  readonly #fetch: typeof globalThis.fetch;
  readonly #headers: Readonly<Record<string, string>>;

  constructor(config: ReserbaseClientConfig) {
    this.#baseUrl = baseUrl(config.baseUrl);
    this.#fetch = config.fetch ?? globalThis.fetch.bind(globalThis);
    this.#headers = Object.freeze({ ...(config.headers ?? {}) });
  }

  async invoke(
    operationId: CoreOperationId,
    input: OperationInput = {},
  ): Promise<JsonValue | undefined> {
    const operation = operationsById.get(operationId);
    if (operation === undefined) throw new TypeError("Core operation is invalid.");
    const path = operation.path.replace(/\{([^}]+)\}/g, (_, key: string) => {
      const value = input.path?.[key];
      if (typeof value !== "string" || value.length === 0) {
        throw new TypeError(`Path field ${key} is required.`);
      }
      return encodeURIComponent(value);
    });
    const url = new URL(`${this.#baseUrl}${path}`);
    for (const [key, value] of Object.entries(input.query ?? {})) {
      if (value !== undefined && value !== null) {
        url.searchParams.set(key, String(value));
      }
    }
    const headers = new Headers({
      accept: "application/json",
      ...this.#headers,
      ...(input.headers ?? {}),
    });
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
      ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    }));
    const text = response.status === 204 ? "" : await response.text();
    let decoded: unknown;
    if (text !== "") {
      try {
        decoded = JSON.parse(text);
      } catch {
        decoded = text;
      }
    }
    if (!response.ok) {
      const body = apiErrorBody(decoded) ?? {
        code: "INVALID_API_ERROR",
        message: "The server returned an invalid error response.",
        requestId: response.headers.get("x-request-id") ?? "unknown",
      };
      throw new ReserbaseApiError(response.status, body);
    }
    return decoded as JsonValue | undefined;
  }

  apiCredentialCreate(input: OperationInput = {}) {
    return this.invoke("apiCredential.create", input);
  }

  apiCredentialList(input: OperationInput = {}) {
    return this.invoke("apiCredential.list", input);
  }

  apiCredentialRevoke(input: OperationInput = {}) {
    return this.invoke("apiCredential.revoke", input);
  }

  applicationPasswordCreate(input: OperationInput = {}) {
    return this.invoke("applicationPassword.create", input);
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

  availabilityRead(input: OperationInput = {}) {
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

  bookingCreate(input: OperationInput = {}) {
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

  oauthClientCreate(input: OperationInput = {}) {
    return this.invoke("oauthClient.create", input);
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

  policyPutOverride(input: OperationInput = {}) {
    return this.invoke("policy.putOverride", input);
  }

  policyReadResolved(input: OperationInput = {}) {
    return this.invoke("policy.readResolved", input);
  }

  policyRemoveOverride(input: OperationInput = {}) {
    return this.invoke("policy.removeOverride", input);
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

  waitlistJoin(input: OperationInput = {}) {
    return this.invoke("waitlist.join", input);
  }

  waitlistLeave(input: OperationInput = {}) {
    return this.invoke("waitlist.leave", input);
  }

  waitlistListManaged(input: OperationInput = {}) {
    return this.invoke("waitlist.listManaged", input);
  }

  waitlistReadOwn(input: OperationInput = {}) {
    return this.invoke("waitlist.readOwn", input);
  }
}

export function createReserbaseClient(config: ReserbaseClientConfig) {
  return new ReserbaseClient(config);
}
