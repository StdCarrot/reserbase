import {
  createApplicationResult,
  requireOrganizationContext,
  type ApplicationResult,
  type ReserbaseRequestContext,
} from "@reserbase/core";

import {
  CORE_OPERATION_CATALOG,
  CORE_OPERATION_IDS,
  type CoreOperationId,
} from "./core-operation-catalog.js";
import {
  isOneTimeSecretIssuance,
  type OneTimeSecretIssuance,
} from "./one-time-secret-result.js";
import type {
  PublicAuthorizationService,
  PublicAuthorizationTarget,
} from "../authorization/authorization-service.js";

export type OneTimeSecretOperationId =
  | "oauthClient.create"
  | "apiCredential.create"
  | "applicationPassword.create"
  | "webhookSubscription.create"
  | "webhookSubscription.rotate";

export type PublicOperationResult =
  | ApplicationResult
  | OneTimeSecretIssuance;

export type PublicOperationResultFor<OperationId extends CoreOperationId> =
  OperationId extends OneTimeSecretOperationId
    ? OneTimeSecretIssuance
    : ApplicationResult;

export type PublicOperationHandler<
  Result extends PublicOperationResult = ApplicationResult,
> = (
  ...arguments_: never[]
) => Promise<Result>;

type Family<
  Method extends string,
  IssuanceMethod extends Method = never,
> = Readonly<{
  [Key in Method]: PublicOperationHandler<
    Key extends IssuanceMethod ? OneTimeSecretIssuance : ApplicationResult
  >;
}>;

export interface CoreOperationServiceFamilies {
  readonly systemOrganization: Family<
    "list" | "read" | "create" | "update" | "deactivate"
  >;
  readonly organization: Family<"read" | "update">;
  readonly scope: Family<
    "list" | "read" | "create" | "update" | "move" | "deactivate"
  >;
  readonly membership: Family<
    "list" | "read" | "create" | "update" | "deactivate"
  >;
  readonly resource: Family<
    "list" | "read" | "create" | "update" | "deactivate"
  >;
  readonly resourcePool: Family<
    "list" | "read" | "create" | "update" | "deactivate"
  >;
  readonly service: Family<
    "list" | "read" | "create" | "update" | "deactivate"
  >;
  readonly serviceOffering: Family<
    "list" | "read" | "create" | "update" | "deactivate"
  >;
  readonly policy: Family<"readResolved" | "putOverride" | "removeOverride">;
  readonly schedule: Family<"read" | "replace">;
  readonly availability: Family<"read">;
  readonly occurrence: Family<
    "list" | "read" | "create" | "update" | "deactivate"
  >;
  readonly booking: Family<
    | "list"
    | "read"
    | "create"
    | "approve"
    | "reject"
    | "assign"
    | "reassign"
    | "reschedule"
    | "changePartySize"
    | "cancel"
    | "complete"
    | "markNoShow"
  >;
  readonly bookingSeries: Family<
    "read" | "create" | "editOccurrence" | "splitForward" | "editWhole"
  >;
  readonly waitlist: Family<
    "join" | "readOwn" | "leave" | "listManaged" | "promote"
  >;
  readonly webhookSubscription: Family<
    "create" | "read" | "update" | "disable" | "rotate" | "test" | "inspect",
    "create" | "rotate"
  >;
  readonly paymentIntent: Family<"create" | "cancel" | "reconcile">;
  readonly refundIntent: Family<"createFull" | "createPartial" | "reconcile">;
  readonly notificationTemplate: Family<"list" | "read" | "put" | "disable">;
  readonly providerState: Family<"list">;
  readonly deadLetter: Family<"list" | "read" | "replay">;
  readonly audit: Family<"list" | "read">;
  readonly user: Family<"list" | "create">;
  readonly authSession: Family<"list" | "revoke">;
  readonly multiFactor: Family<"read" | "reset">;
  readonly oauthClient: Family<"list" | "create" | "revoke", "create">;
  readonly signingKey: Family<"list" | "rotate" | "revoke">;
  readonly externalIdentity: Family<"list" | "link" | "revoke">;
  readonly apiCredential: Family<"list" | "create" | "revoke", "create">;
  readonly applicationPassword: Family<
    "list" | "create" | "revoke",
    "create"
  >;
}

export type CoreOperationServices = Readonly<
  {
    [OperationId in CoreOperationId]: PublicOperationHandler<
      PublicOperationResultFor<OperationId>
    >;
  }
>;

export interface AuthorizedPublicOperationInvocation {
  readonly context: ReserbaseRequestContext;
  readonly target: PublicAuthorizationTarget;
  readonly arguments?: readonly unknown[];
}

export type AuthorizedPublicOperationHandler<
  Result extends PublicOperationResult = ApplicationResult,
> = (
  invocation: AuthorizedPublicOperationInvocation,
) => Promise<Result>;

export type AuthorizedCoreOperationServices = Readonly<
  {
    [OperationId in CoreOperationId]: AuthorizedPublicOperationHandler<
      PublicOperationResultFor<OperationId>
    >;
  }
>;

const FAMILY_METHODS = Object.freeze({
  systemOrganization: ["list", "read", "create", "update", "deactivate"],
  organization: ["read", "update"],
  scope: ["list", "read", "create", "update", "move", "deactivate"],
  membership: ["list", "read", "create", "update", "deactivate"],
  resource: ["list", "read", "create", "update", "deactivate"],
  resourcePool: ["list", "read", "create", "update", "deactivate"],
  service: ["list", "read", "create", "update", "deactivate"],
  serviceOffering: ["list", "read", "create", "update", "deactivate"],
  policy: ["readResolved", "putOverride", "removeOverride"],
  schedule: ["read", "replace"],
  availability: ["read"],
  occurrence: ["list", "read", "create", "update", "deactivate"],
  booking: [
    "list", "read", "create", "approve", "reject", "assign", "reassign",
    "reschedule", "changePartySize", "cancel", "complete", "markNoShow",
  ],
  bookingSeries: [
    "read", "create", "editOccurrence", "splitForward", "editWhole",
  ],
  waitlist: ["join", "readOwn", "leave", "listManaged", "promote"],
  webhookSubscription: [
    "create", "read", "update", "disable", "rotate", "test", "inspect",
  ],
  paymentIntent: ["create", "cancel", "reconcile"],
  refundIntent: ["createFull", "createPartial", "reconcile"],
  notificationTemplate: ["list", "read", "put", "disable"],
  providerState: ["list"],
  deadLetter: ["list", "read", "replay"],
  audit: ["list", "read"],
  user: ["list", "create"],
  authSession: ["list", "revoke"],
  multiFactor: ["read", "reset"],
  oauthClient: ["list", "create", "revoke"],
  signingKey: ["list", "rotate", "revoke"],
  externalIdentity: ["list", "link", "revoke"],
  apiCredential: ["list", "create", "revoke"],
  applicationPassword: ["list", "create", "revoke"],
} as const satisfies Readonly<Record<
  keyof CoreOperationServiceFamilies,
  readonly string[]
>>);

function requireExactFamilies(value: unknown): asserts value is CoreOperationServiceFamilies {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Core operation service families are invalid.");
  }
  const record = value as Readonly<Record<string, unknown>>;
  const expectedFamilies = Object.keys(FAMILY_METHODS);
  if (
    Object.keys(record).length !== expectedFamilies.length
    || expectedFamilies.some((family) => !Object.hasOwn(record, family))
  ) {
    throw new TypeError("Core operation service families are incomplete.");
  }
  for (const family of expectedFamilies as (keyof typeof FAMILY_METHODS)[]) {
    const service = record[family];
    if (typeof service !== "object" || service === null || Array.isArray(service)) {
      throw new TypeError(`Core ${family} operation service is invalid.`);
    }
    const methods = FAMILY_METHODS[family];
    const serviceRecord = service as Readonly<Record<string, unknown>>;
    if (
      Object.keys(serviceRecord).length !== methods.length
      || methods.some((method) => typeof serviceRecord[method] !== "function")
    ) {
      throw new TypeError(`Core ${family} operation service is incomplete.`);
    }
  }
}

export function createCoreOperationServices(
  suppliedFamilies: CoreOperationServiceFamilies,
): CoreOperationServices {
  requireExactFamilies(suppliedFamilies);
  const f = suppliedFamilies;
  const services = {
    "systemOrganization.list": f.systemOrganization.list,
    "systemOrganization.read": f.systemOrganization.read,
    "systemOrganization.create": f.systemOrganization.create,
    "systemOrganization.update": f.systemOrganization.update,
    "systemOrganization.deactivate": f.systemOrganization.deactivate,
    "organization.read": f.organization.read,
    "organization.update": f.organization.update,
    "scope.list": f.scope.list,
    "scope.read": f.scope.read,
    "scope.create": f.scope.create,
    "scope.update": f.scope.update,
    "scope.move": f.scope.move,
    "scope.deactivate": f.scope.deactivate,
    "membership.list": f.membership.list,
    "membership.read": f.membership.read,
    "membership.create": f.membership.create,
    "membership.update": f.membership.update,
    "membership.deactivate": f.membership.deactivate,
    "resource.list": f.resource.list,
    "resource.read": f.resource.read,
    "resource.create": f.resource.create,
    "resource.update": f.resource.update,
    "resource.deactivate": f.resource.deactivate,
    "resourcePool.list": f.resourcePool.list,
    "resourcePool.read": f.resourcePool.read,
    "resourcePool.create": f.resourcePool.create,
    "resourcePool.update": f.resourcePool.update,
    "resourcePool.deactivate": f.resourcePool.deactivate,
    "service.list": f.service.list,
    "service.read": f.service.read,
    "service.create": f.service.create,
    "service.update": f.service.update,
    "service.deactivate": f.service.deactivate,
    "serviceOffering.list": f.serviceOffering.list,
    "serviceOffering.read": f.serviceOffering.read,
    "serviceOffering.create": f.serviceOffering.create,
    "serviceOffering.update": f.serviceOffering.update,
    "serviceOffering.deactivate": f.serviceOffering.deactivate,
    "policy.readResolved": f.policy.readResolved,
    "policy.putOverride": f.policy.putOverride,
    "policy.removeOverride": f.policy.removeOverride,
    "schedule.read": f.schedule.read,
    "schedule.replace": f.schedule.replace,
    "availability.read": f.availability.read,
    "occurrence.list": f.occurrence.list,
    "occurrence.read": f.occurrence.read,
    "occurrence.create": f.occurrence.create,
    "occurrence.update": f.occurrence.update,
    "occurrence.deactivate": f.occurrence.deactivate,
    "booking.list": f.booking.list,
    "booking.read": f.booking.read,
    "booking.create": f.booking.create,
    "booking.approve": f.booking.approve,
    "booking.reject": f.booking.reject,
    "booking.assign": f.booking.assign,
    "booking.reassign": f.booking.reassign,
    "booking.reschedule": f.booking.reschedule,
    "booking.changePartySize": f.booking.changePartySize,
    "booking.cancel": f.booking.cancel,
    "booking.complete": f.booking.complete,
    "booking.markNoShow": f.booking.markNoShow,
    "bookingSeries.read": f.bookingSeries.read,
    "bookingSeries.create": f.bookingSeries.create,
    "bookingSeries.editOccurrence": f.bookingSeries.editOccurrence,
    "bookingSeries.splitForward": f.bookingSeries.splitForward,
    "bookingSeries.editWhole": f.bookingSeries.editWhole,
    "waitlist.join": f.waitlist.join,
    "waitlist.readOwn": f.waitlist.readOwn,
    "waitlist.leave": f.waitlist.leave,
    "waitlist.listManaged": f.waitlist.listManaged,
    "waitlist.promote": f.waitlist.promote,
    "webhookSubscription.create": f.webhookSubscription.create,
    "webhookSubscription.read": f.webhookSubscription.read,
    "webhookSubscription.update": f.webhookSubscription.update,
    "webhookSubscription.disable": f.webhookSubscription.disable,
    "webhookSubscription.rotate": f.webhookSubscription.rotate,
    "webhookSubscription.test": f.webhookSubscription.test,
    "webhookSubscription.inspect": f.webhookSubscription.inspect,
    "paymentIntent.create": f.paymentIntent.create,
    "paymentIntent.cancel": f.paymentIntent.cancel,
    "paymentIntent.reconcile": f.paymentIntent.reconcile,
    "refundIntent.createFull": f.refundIntent.createFull,
    "refundIntent.createPartial": f.refundIntent.createPartial,
    "refundIntent.reconcile": f.refundIntent.reconcile,
    "notificationTemplate.list": f.notificationTemplate.list,
    "notificationTemplate.read": f.notificationTemplate.read,
    "notificationTemplate.put": f.notificationTemplate.put,
    "notificationTemplate.disable": f.notificationTemplate.disable,
    "providerState.list": f.providerState.list,
    "deadLetter.list": f.deadLetter.list,
    "deadLetter.read": f.deadLetter.read,
    "deadLetter.replay": f.deadLetter.replay,
    "audit.list": f.audit.list,
    "audit.read": f.audit.read,
    "user.list": f.user.list,
    "user.create": f.user.create,
    "authSession.list": f.authSession.list,
    "authSession.revoke": f.authSession.revoke,
    "multiFactor.read": f.multiFactor.read,
    "multiFactor.reset": f.multiFactor.reset,
    "oauthClient.list": f.oauthClient.list,
    "oauthClient.create": f.oauthClient.create,
    "oauthClient.revoke": f.oauthClient.revoke,
    "signingKey.list": f.signingKey.list,
    "signingKey.rotate": f.signingKey.rotate,
    "signingKey.revoke": f.signingKey.revoke,
    "externalIdentity.list": f.externalIdentity.list,
    "externalIdentity.link": f.externalIdentity.link,
    "externalIdentity.revoke": f.externalIdentity.revoke,
    "apiCredential.list": f.apiCredential.list,
    "apiCredential.create": f.apiCredential.create,
    "apiCredential.revoke": f.apiCredential.revoke,
    "applicationPassword.list": f.applicationPassword.list,
    "applicationPassword.create": f.applicationPassword.create,
    "applicationPassword.revoke": f.applicationPassword.revoke,
  } as const satisfies CoreOperationServices;
  if (Object.keys(services).length !== CORE_OPERATION_IDS.length) {
    throw new TypeError("Core operation service registry is incomplete.");
  }
  return Object.freeze(services);
}

export function createAuthorizedCoreOperationServices(config: Readonly<{
  authorization: PublicAuthorizationService;
  services: CoreOperationServices;
}>): AuthorizedCoreOperationServices {
  if (
    typeof config !== "object"
    || config === null
    || typeof config.authorization?.authorize !== "function"
    || typeof config.services !== "object"
    || config.services === null
    || Object.keys(config.services).length !== CORE_OPERATION_IDS.length
    || CORE_OPERATION_IDS.some((operationId) => (
      typeof config.services[operationId] !== "function"
    ))
  ) {
    throw new TypeError("Authorized core operation services are invalid.");
  }

  const definitions = new Map(CORE_OPERATION_CATALOG.map((definition) => (
    [definition.operationId, definition]
  )));
  const entries = CORE_OPERATION_IDS.map((operationId) => {
    const definition = definitions.get(operationId);
    if (definition === undefined) {
      throw new TypeError(`Core operation ${operationId} is not defined.`);
    }
    const handler = config.services[operationId] as unknown as (
      context: unknown,
      ...arguments_: readonly unknown[]
    ) => Promise<PublicOperationResult>;
    const authorized: AuthorizedPublicOperationHandler<
      PublicOperationResult
    > = async (invocation) => {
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
      const scope = await config.authorization.authorize(
        invocation.context,
        definition,
        invocation.target,
      );
      const serviceContext = scope.kind === "SYSTEM"
        ? scope
        : requireOrganizationContext(invocation.context);
      const arguments_ = Object.freeze([...(invocation.arguments ?? [])]);
      const result = await handler(serviceContext, ...arguments_);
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
      return createApplicationResult(result);
    };
    return [operationId, authorized] as const;
  });

  return Object.freeze(Object.fromEntries(entries)) as AuthorizedCoreOperationServices;
}
