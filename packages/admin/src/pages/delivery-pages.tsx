import {
  DEAD_LETTER_REPLAY_OPERATION_ID,
  NOTIFICATION_TEMPLATE_DISABLE_FORM,
  NOTIFICATION_TEMPLATE_PUT_FORM,
  PAYMENT_RECONCILE_FORM,
  REFUND_RECONCILE_FORM,
  WAITLIST_PROMOTE_FORM,
  WEBHOOK_CREATE_FORM,
  WEBHOOK_DISABLE_FORM,
  WEBHOOK_SPECIALIZED_CONTROL_OPERATION_IDS,
} from "../forms/delivery-forms.js";
import type { CoreOperationId } from "@reserbase/sdk";
import type { CoreAdminPageDefinition } from "./core-pages.js";

interface DeliveryAdminPageDefinition extends CoreAdminPageDefinition {
  readonly operationIds: readonly CoreOperationId[];
  readonly controlOperationIds: readonly CoreOperationId[];
}

interface DeliveryAdminPageSource extends CoreAdminPageDefinition {
  readonly operationIds: readonly CoreOperationId[];
  readonly specializedControlOperationIds?: readonly CoreOperationId[];
}

function deliveryPage(source: DeliveryAdminPageSource): DeliveryAdminPageDefinition {
  const {
    specializedControlOperationIds = [],
    ...definition
  } = source;
  const controlOperationIds = Object.freeze([
    definition.queryOperation,
    definition.form?.operationId,
    definition.pathForm?.operationId,
    ...specializedControlOperationIds,
  ].filter((operationId): operationId is CoreOperationId => (
    operationId !== undefined
  )));
  if (
    new Set(controlOperationIds).size !== controlOperationIds.length
    || controlOperationIds.some((operationId) => (
      !definition.operationIds.includes(operationId)
    ))
  ) {
    throw new TypeError(`Delivery administration page ${definition.id} has invalid controls.`);
  }
  return Object.freeze({
    ...definition,
    operationIds: Object.freeze([...definition.operationIds]),
    controlOperationIds,
  });
}

export const DELIVERY_ADMIN_PAGES = Object.freeze([
  deliveryPage({
    id: "waitlists",
    label: "Waitlists",
    segment: "waitlists",
    capability: "waitlistManage",
    manageCapability: "waitlistManage",
    description: "Managed waitlist order, holds, and promotion state.",
    queryOperation: "waitlist.listManaged",
    pathForm: WAITLIST_PROMOTE_FORM,
    operationIds: Object.freeze([
      "waitlist.join",
      "waitlist.readOwn",
      "waitlist.leave",
      "waitlist.accept",
      "waitlist.listManaged",
      "waitlist.promote",
    ] as const),
  }),
  deliveryPage({
    id: "webhooks",
    label: "Webhook subscriptions",
    segment: "webhooks",
    capability: "webhookRead",
    manageCapability: "webhookManage",
    description: "Signed webhook endpoints and delivery inspection.",
    form: WEBHOOK_CREATE_FORM,
    pathForm: WEBHOOK_DISABLE_FORM,
    operationIds: Object.freeze([
      "webhookSubscription.create",
      "webhookSubscription.read",
      "webhookSubscription.update",
      "webhookSubscription.disable",
      "webhookSubscription.rotate",
      "webhookSubscription.test",
      "webhookSubscription.inspect",
    ] as const),
    specializedControlOperationIds: WEBHOOK_SPECIALIZED_CONTROL_OPERATION_IDS,
  }),
  deliveryPage({
    id: "payments",
    label: "Payments",
    segment: "payments",
    capability: "paymentManage",
    manageCapability: "paymentManage",
    description: "Payment intent recovery and provider reconciliation.",
    pathForm: PAYMENT_RECONCILE_FORM,
    operationIds: Object.freeze([
      "paymentIntent.create",
      "paymentIntent.cancel",
      "paymentIntent.reconcile",
    ] as const),
  }),
  deliveryPage({
    id: "refunds",
    label: "Refunds",
    segment: "refunds",
    capability: "refundManage",
    manageCapability: "refundManage",
    description: "Refund intent recovery and provider reconciliation.",
    pathForm: REFUND_RECONCILE_FORM,
    operationIds: Object.freeze([
      "refundIntent.createFull",
      "refundIntent.createPartial",
      "refundIntent.reconcile",
    ] as const),
  }),
  deliveryPage({
    id: "notification-templates",
    label: "Notification templates",
    segment: "notification-templates",
    capability: "notificationRead",
    manageCapability: "notificationManage",
    description: "Localized notification template revisions and lifecycle state.",
    queryOperation: "notificationTemplate.list",
    pathForm: NOTIFICATION_TEMPLATE_PUT_FORM,
    operationIds: Object.freeze([
      "notificationTemplate.list",
      "notificationTemplate.read",
      "notificationTemplate.put",
      "notificationTemplate.disable",
    ] as const),
    specializedControlOperationIds: Object.freeze([
      NOTIFICATION_TEMPLATE_DISABLE_FORM.operationId,
    ]),
  }),
  deliveryPage({
    id: "provider-state",
    label: "Provider state",
    segment: "provider-state",
    capability: "providerRead",
    description: "Configured delivery provider availability without credentials.",
    queryOperation: "providerState.list",
    operationIds: Object.freeze(["providerState.list"] as const),
  }),
  deliveryPage({
    id: "dead-letters",
    label: "Dead letters",
    segment: "dead-letters",
    capability: "deadLetterRead",
    manageCapability: "deadLetterManage",
    description: "Exhausted delivery attempts, safe failure history, and replay.",
    queryOperation: "deadLetter.list",
    operationIds: Object.freeze([
      "deadLetter.list",
      "deadLetter.read",
      "deadLetter.replay",
    ] as const),
    specializedControlOperationIds: Object.freeze([
      DEAD_LETTER_REPLAY_OPERATION_ID,
    ]),
  }),
] as const satisfies readonly DeliveryAdminPageDefinition[]);

export const DELIVERY_ADMIN_OPERATION_OWNERSHIP = Object.freeze(
  DELIVERY_ADMIN_PAGES.flatMap((page) => page.operationIds.map((operationId) => (
    Object.freeze({
      operationId,
      administrationPageId: page.id,
      controlPageIds: Object.freeze(DELIVERY_ADMIN_PAGES
        .filter((candidate) => candidate.controlOperationIds.includes(operationId))
        .map(({ id }) => id)),
    })
  ))),
);
