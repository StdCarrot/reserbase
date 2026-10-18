export type Stage5IdempotencyClassification =
  | "NOT_APPLICABLE"
  | "OPTIONAL"
  | "REQUIRED"
  | "UNSUPPORTED";

export type Stage5AuditClassification = "READ_ONLY" | "AUDITED_MUTATION";

export interface Stage5DeliveryOperationContract {
  readonly operationId: string;
  readonly permissionId: string;
  readonly idempotency: Stage5IdempotencyClassification;
  readonly scope: "ORGANIZATION";
  readonly audit: Stage5AuditClassification;
  readonly administrationPageId: string;
}

const required = new Set([
  "waitlist.join",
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

function operation(
  operationId: string,
  permissionId: string,
  administrationPageId: string,
): Stage5DeliveryOperationContract {
  return Object.freeze({
    operationId,
    permissionId,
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
    administrationPageId,
  });
}

export const STAGE_5_DELIVERY_OPERATION_CONTRACTS = Object.freeze([
  operation("waitlist.join", "reserbase.waitlist.join", "waitlists"),
  operation("waitlist.readOwn", "reserbase.waitlist.read", "waitlists"),
  operation("waitlist.leave", "reserbase.waitlist.join", "waitlists"),
  operation("waitlist.listManaged", "reserbase.waitlist.manage", "waitlists"),
  operation("waitlist.promote", "reserbase.waitlist.manage", "waitlists"),
  operation("webhookSubscription.create", "reserbase.webhook.manage", "webhooks"),
  operation("webhookSubscription.read", "reserbase.webhook.read", "webhooks"),
  operation("webhookSubscription.update", "reserbase.webhook.manage", "webhooks"),
  operation("webhookSubscription.disable", "reserbase.webhook.manage", "webhooks"),
  operation("webhookSubscription.rotate", "reserbase.webhook.manage", "webhooks"),
  operation("webhookSubscription.test", "reserbase.webhook.manage", "webhooks"),
  operation("webhookSubscription.inspect", "reserbase.webhook.read", "webhooks"),
  operation("paymentIntent.create", "reserbase.payment.create", "payments"),
  operation("paymentIntent.cancel", "reserbase.payment.create", "payments"),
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

export interface Stage5DeliveryOperationObservation
  extends Stage5DeliveryOperationContract {
  readonly serviceEntry: boolean;
  readonly routeEntry: boolean;
}

function canonical(value: Stage5DeliveryOperationContract) {
  return JSON.stringify(value);
}

export function assertStage5DeliveryContracts(
  observations: readonly Stage5DeliveryOperationObservation[],
) {
  if (!Array.isArray(observations)) {
    throw new TypeError("Stage 5 delivery observations are invalid.");
  }
  const expectedIds = STAGE_5_DELIVERY_OPERATION_IDS;
  const observedIds = observations.map(({ operationId }) => operationId);
  if (
    new Set(observedIds).size !== observations.length
    || JSON.stringify(observedIds) !== JSON.stringify(expectedIds)
  ) {
    throw new TypeError("Stage 5 delivery operation registry is incomplete.");
  }
  for (let index = 0; index < observations.length; index += 1) {
    const observed = observations[index]!;
    const expected = STAGE_5_DELIVERY_OPERATION_CONTRACTS[index]!;
    const { serviceEntry, routeEntry, ...contract } = observed;
    if (
      canonical(contract) !== canonical(expected)
      || serviceEntry !== true
      || routeEntry !== true
    ) {
      throw new TypeError(
        `Stage 5 delivery operation ${expected.operationId} is incomplete.`,
      );
    }
  }
  return true;
}
