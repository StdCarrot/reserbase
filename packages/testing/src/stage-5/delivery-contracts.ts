export type Stage5IdempotencyClassification =
  | "NOT_APPLICABLE"
  | "OPTIONAL"
  | "REQUIRED"
  | "UNSUPPORTED";

export type Stage5AuditClassification = "READ_ONLY" | "AUDITED_MUTATION";

export interface Stage5DeliveryOperationContract {
  readonly operationId: string;
  readonly permissionId: string;
  readonly additionalPermissionAlternatives?: readonly (readonly string[])[];
  readonly idempotency: Stage5IdempotencyClassification;
  readonly scope: "ORGANIZATION";
  readonly audit: Stage5AuditClassification;
  readonly route: Readonly<{ method: string; path: string }>;
  readonly administrationPageId: string;
  readonly administrationControlRequired: boolean;
}

const required = new Set([
  "waitlist.join",
  "waitlist.accept",
  "waitlist.promote",
  "webhookSubscription.test",
  "paymentIntent.create",
  "paymentIntent.cancel",
  "paymentIntent.reconcile",
  "refundIntent.createFull",
  "refundIntent.createPartial",
  "refundIntent.reconcile",
]);
const oneTime = new Set([
  "webhookSubscription.create",
  "webhookSubscription.rotate",
]);
const mutations = new Set([
  "waitlist.join",
  "waitlist.leave",
  "waitlist.accept",
  "waitlist.promote",
  "webhookSubscription.create",
  "webhookSubscription.update",
  "webhookSubscription.disable",
  "webhookSubscription.rotate",
  "webhookSubscription.test",
  "paymentIntent.create",
  "paymentIntent.cancel",
  "paymentIntent.reconcile",
  "refundIntent.createFull",
  "refundIntent.createPartial",
  "refundIntent.reconcile",
  "notificationTemplate.put",
  "notificationTemplate.disable",
  "deadLetter.replay",
]);
const administrationControls = new Set([
  "waitlist.listManaged",
  "waitlist.promote",
  "webhookSubscription.create",
  "webhookSubscription.read",
  "webhookSubscription.disable",
  "webhookSubscription.rotate",
  "webhookSubscription.test",
  "webhookSubscription.inspect",
  "paymentIntent.reconcile",
  "refundIntent.reconcile",
  "notificationTemplate.list",
  "notificationTemplate.put",
  "notificationTemplate.disable",
  "providerState.list",
  "deadLetter.list",
  "deadLetter.replay",
]);
const routes = Object.freeze({
  "waitlist.join": ["POST", "/waitlist"],
  "waitlist.readOwn": ["GET", "/waitlist/:waitlistEntryId"],
  "waitlist.leave": ["DELETE", "/waitlist/:waitlistEntryId"],
  "waitlist.accept": ["POST", "/waitlist/:waitlistEntryId/accept"],
  "waitlist.listManaged": ["GET", "/waitlist/managed"],
  "waitlist.promote": ["POST", "/waitlist/:waitlistEntryId/promote"],
  "webhookSubscription.create": ["POST", "/webhook-subscriptions"],
  "webhookSubscription.read": ["GET", "/webhook-subscriptions/:subscriptionId"],
  "webhookSubscription.update": ["PATCH", "/webhook-subscriptions/:subscriptionId"],
  "webhookSubscription.disable": ["DELETE", "/webhook-subscriptions/:subscriptionId"],
  "webhookSubscription.rotate": ["POST", "/webhook-subscriptions/:subscriptionId/rotate"],
  "webhookSubscription.test": ["POST", "/webhook-subscriptions/:subscriptionId/test"],
  "webhookSubscription.inspect": ["GET", "/webhook-subscriptions/:subscriptionId/deliveries"],
  "paymentIntent.create": ["POST", "/bookings/:bookingId/payment-intents"],
  "paymentIntent.cancel": ["POST", "/payment-intents/:paymentIntentId/cancel"],
  "paymentIntent.reconcile": ["POST", "/payment-intents/:paymentIntentId/reconcile"],
  "refundIntent.createFull": ["POST", "/payment-intents/:paymentIntentId/refunds/full"],
  "refundIntent.createPartial": ["POST", "/payment-intents/:paymentIntentId/refunds/partial"],
  "refundIntent.reconcile": ["POST", "/refund-intents/:refundIntentId/reconcile"],
  "notificationTemplate.list": ["GET", "/notification-templates"],
  "notificationTemplate.read": ["GET", "/notification-templates/:templateId"],
  "notificationTemplate.put": ["PUT", "/notification-templates/:templateId"],
  "notificationTemplate.disable": ["DELETE", "/notification-templates/:templateId"],
  "providerState.list": ["GET", "/provider-state"],
  "deadLetter.list": ["GET", "/dead-letters"],
  "deadLetter.read": ["GET", "/dead-letters/:eventId"],
  "deadLetter.replay": ["POST", "/dead-letters/:eventId/replay"],
} as const satisfies Readonly<Record<string, readonly [string, string]>>);

function operation(
  operationId: string,
  permissionId: string,
  administrationPageId: string,
  ...additionalPermissionIds: string[]
): Stage5DeliveryOperationContract {
  const route = routes[operationId as keyof typeof routes];
  if (route === undefined) {
    throw new TypeError(`Stage 5 delivery route ${operationId} is missing.`);
  }
  return Object.freeze({
    operationId,
    permissionId,
    ...(additionalPermissionIds.length === 0 ? {} : {
      additionalPermissionAlternatives: Object.freeze(
        additionalPermissionIds.map((id) => Object.freeze([id])),
      ),
    }),
    idempotency: required.has(operationId)
      ? "REQUIRED"
      : oneTime.has(operationId)
        ? "UNSUPPORTED"
        : mutations.has(operationId)
          ? "OPTIONAL"
          : "NOT_APPLICABLE",
    scope: "ORGANIZATION" as const,
    audit: mutations.has(operationId)
      ? "AUDITED_MUTATION" as const
      : "READ_ONLY" as const,
    route: Object.freeze({ method: route[0], path: route[1] }),
    administrationPageId,
    administrationControlRequired: administrationControls.has(operationId),
  });
}

export const STAGE_5_DELIVERY_OPERATION_CONTRACTS = Object.freeze([
  operation("waitlist.join", "reserbase.waitlist.join", "waitlists"),
  operation("waitlist.readOwn", "reserbase.waitlist.read", "waitlists"),
  operation("waitlist.leave", "reserbase.waitlist.join", "waitlists"),
  operation("waitlist.accept", "reserbase.waitlist.join", "waitlists"),
  operation("waitlist.listManaged", "reserbase.waitlist.manage", "waitlists"),
  operation("waitlist.promote", "reserbase.waitlist.manage", "waitlists"),
  operation("webhookSubscription.create", "reserbase.webhook.manage", "webhooks"),
  operation("webhookSubscription.read", "reserbase.webhook.read", "webhooks"),
  operation("webhookSubscription.update", "reserbase.webhook.manage", "webhooks"),
  operation("webhookSubscription.disable", "reserbase.webhook.manage", "webhooks"),
  operation("webhookSubscription.rotate", "reserbase.webhook.manage", "webhooks"),
  operation("webhookSubscription.test", "reserbase.webhook.manage", "webhooks"),
  operation("webhookSubscription.inspect", "reserbase.webhook.read", "webhooks"),
  operation("paymentIntent.create", "reserbase.payment.create", "payments", "reserbase.payment.manage"),
  operation("paymentIntent.cancel", "reserbase.payment.create", "payments", "reserbase.payment.manage"),
  operation("paymentIntent.reconcile", "reserbase.payment.manage", "payments"),
  operation("refundIntent.createFull", "reserbase.refund.manage", "refunds"),
  operation("refundIntent.createPartial", "reserbase.refund.manage", "refunds"),
  operation("refundIntent.reconcile", "reserbase.refund.manage", "refunds"),
  operation("notificationTemplate.list", "reserbase.notification.read", "notification-templates"),
  operation("notificationTemplate.read", "reserbase.notification.read", "notification-templates"),
  operation("notificationTemplate.put", "reserbase.notification.manage", "notification-templates"),
  operation("notificationTemplate.disable", "reserbase.notification.manage", "notification-templates"),
  operation("providerState.list", "reserbase.provider.read", "provider-state"),
  operation("deadLetter.list", "reserbase.dead-letter.read", "dead-letters"),
  operation("deadLetter.read", "reserbase.dead-letter.read", "dead-letters"),
  operation("deadLetter.replay", "reserbase.dead-letter.manage", "dead-letters"),
] as const satisfies readonly Stage5DeliveryOperationContract[]);

export const STAGE_5_DELIVERY_OPERATION_IDS = Object.freeze(
  STAGE_5_DELIVERY_OPERATION_CONTRACTS.map(({ operationId }) => operationId),
);

export interface Stage5ServerDeliveryOperationObservation {
  readonly operationId: string;
  readonly permissionAlternatives: readonly (readonly string[])[];
  readonly idempotency: Stage5IdempotencyClassification;
  readonly scope: "ORGANIZATION" | "UNSCOPED";
  readonly audit: Stage5AuditClassification;
  readonly serviceEntry: boolean;
  readonly routeEntries: readonly Readonly<{
    method: string;
    path: string;
  }>[];
}

export interface Stage5AdministrationDeliveryOperationObservation {
  readonly operationId: string;
  readonly administrationPageId: string;
  readonly controlPageIds: readonly string[];
}

function canonical(value: unknown) {
  return JSON.stringify(value);
}

function requireExactRegistry(
  observations: readonly Readonly<{ operationId: string }>[],
  label: string,
) {
  if (!Array.isArray(observations)) {
    throw new TypeError(`Stage 5 ${label} observations are invalid.`);
  }
  const expectedIds = STAGE_5_DELIVERY_OPERATION_IDS;
  const observedIds = observations.map(({ operationId }) => operationId);
  if (
    new Set(observedIds).size !== observations.length
    || JSON.stringify(observedIds) !== JSON.stringify(expectedIds)
  ) {
    throw new TypeError(`Stage 5 ${label} operation registry is incomplete.`);
  }
}

export function assertStage5ServerDeliveryContracts(
  observations: readonly Stage5ServerDeliveryOperationObservation[],
) {
  requireExactRegistry(observations, "server delivery");
  for (let index = 0; index < observations.length; index += 1) {
    const observed = observations[index]!;
    const expected = STAGE_5_DELIVERY_OPERATION_CONTRACTS[index]!;
    if (
      observed.operationId !== expected.operationId
      || canonical(observed.permissionAlternatives) !== canonical([
        [expected.permissionId],
        ...(expected.additionalPermissionAlternatives ?? []),
      ])
      || observed.idempotency !== expected.idempotency
      || observed.scope !== expected.scope
      || observed.audit !== expected.audit
      || observed.serviceEntry !== true
      || canonical(observed.routeEntries) !== canonical([expected.route])
    ) {
      throw new TypeError(
        `Stage 5 server delivery operation ${expected.operationId} is incomplete.`,
      );
    }
  }
  return true;
}

export function assertStage5AdministrationDeliveryContracts(
  observations: readonly Stage5AdministrationDeliveryOperationObservation[],
) {
  requireExactRegistry(observations, "administration delivery");
  for (let index = 0; index < observations.length; index += 1) {
    const observed = observations[index]!;
    const expected = STAGE_5_DELIVERY_OPERATION_CONTRACTS[index]!;
    if (
      observed.operationId !== expected.operationId
      || observed.administrationPageId !== expected.administrationPageId
      || canonical(observed.controlPageIds) !== canonical(
        expected.administrationControlRequired
          ? [expected.administrationPageId]
          : [],
      )
    ) {
      throw new TypeError(
        `Stage 5 administration delivery operation ${expected.operationId} is incomplete.`,
      );
    }
  }
  return true;
}
