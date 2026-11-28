import type { FormEvent } from "react";

import type { OperationInput } from "@reserbase/sdk";

import type {
  AdminFormSubmit,
  AdminQuerySubmit,
  CoreFormDefinition,
} from "./core-forms.js";
import { PathMutationForm } from "./core-forms.js";
import type { AdminTranslator } from "../i18n/catalog.js";
import { ENGLISH_ADMIN_TRANSLATOR } from "../i18n/resolve-locale.js";

export interface DeliveryPathFormDefinition {
  readonly operationId: CoreFormDefinition["operationId"];
  readonly title: string;
  readonly pathFields: readonly Readonly<{ name: string; label: string }>[];
  readonly bodyFields: CoreFormDefinition["fields"];
}

export const WEBHOOK_CREATE_FORM = Object.freeze({
  operationId: "webhookSubscription.create",
  title: "Create webhook subscription",
  fields: Object.freeze([
    Object.freeze({ name: "subscriptionId", label: "Webhook subscription identifier" }),
    Object.freeze({ name: "endpointUrl", label: "Endpoint URL" }),
    Object.freeze({ name: "eventTypes", label: "Event types as JSON", kind: "json" }),
  ]),
} as const satisfies CoreFormDefinition);

export const WAITLIST_PROMOTE_FORM = Object.freeze({
  operationId: "waitlist.promote",
  title: "Promote waitlist entry",
  pathFields: Object.freeze([
    Object.freeze({ name: "waitlistEntryId", label: "Waitlist entry identifier" }),
  ]),
  bodyFields: Object.freeze([]),
} as const satisfies DeliveryPathFormDefinition);

export const WEBHOOK_DISABLE_FORM = Object.freeze({
  operationId: "webhookSubscription.disable",
  title: "Disable webhook subscription",
  pathFields: Object.freeze([
    Object.freeze({ name: "subscriptionId", label: "Webhook subscription identifier" }),
  ]),
  bodyFields: Object.freeze([]),
} as const satisfies DeliveryPathFormDefinition);

export const WEBHOOK_ROTATE_FORM = Object.freeze({
  operationId: "webhookSubscription.rotate",
  title: "Rotate webhook secret",
  pathFields: Object.freeze([
    Object.freeze({ name: "subscriptionId", label: "Webhook subscription identifier" }),
  ]),
  bodyFields: Object.freeze([
    Object.freeze({ name: "overlapSeconds", label: "Overlap seconds", kind: "json" }),
  ]),
} as const satisfies DeliveryPathFormDefinition);

export const WEBHOOK_TEST_FORM = Object.freeze({
  operationId: "webhookSubscription.test",
  title: "Test webhook subscription",
  pathFields: Object.freeze([
    Object.freeze({ name: "subscriptionId", label: "Webhook subscription identifier" }),
  ]),
  bodyFields: Object.freeze([]),
} as const satisfies DeliveryPathFormDefinition);

export const WEBHOOK_READ_OPERATION_ID =
  "webhookSubscription.read" as const;
export const WEBHOOK_INSPECT_OPERATION_ID =
  "webhookSubscription.inspect" as const;
export const WEBHOOK_QUERY_CONTROL_OPERATION_IDS = Object.freeze([
  WEBHOOK_READ_OPERATION_ID,
  WEBHOOK_INSPECT_OPERATION_ID,
] as const);
export const WEBHOOK_PATH_CONTROL_FORMS = Object.freeze([
  WEBHOOK_ROTATE_FORM,
  WEBHOOK_TEST_FORM,
] as const);
export const WEBHOOK_SPECIALIZED_CONTROL_OPERATION_IDS = Object.freeze([
  ...WEBHOOK_QUERY_CONTROL_OPERATION_IDS,
  ...WEBHOOK_PATH_CONTROL_FORMS.map(({ operationId }) => operationId),
] as const);
export const DEAD_LETTER_REPLAY_OPERATION_ID = "deadLetter.replay" as const;

export const PAYMENT_RECONCILE_FORM = Object.freeze({
  operationId: "paymentIntent.reconcile",
  title: "Reconcile payment intent",
  pathFields: Object.freeze([
    Object.freeze({ name: "paymentIntentId", label: "Payment intent identifier" }),
  ]),
  bodyFields: Object.freeze([]),
} as const satisfies DeliveryPathFormDefinition);

export const REFUND_RECONCILE_FORM = Object.freeze({
  operationId: "refundIntent.reconcile",
  title: "Reconcile refund intent",
  pathFields: Object.freeze([
    Object.freeze({ name: "refundIntentId", label: "Refund intent identifier" }),
  ]),
  bodyFields: Object.freeze([]),
} as const satisfies DeliveryPathFormDefinition);

export const NOTIFICATION_TEMPLATE_PUT_FORM = Object.freeze({
  operationId: "notificationTemplate.put",
  title: "Put notification template",
  pathFields: Object.freeze([
    Object.freeze({ name: "templateId", label: "Notification template identifier" }),
  ]),
  bodyFields: Object.freeze([
    Object.freeze({ name: "eventType", label: "Event type" }),
    Object.freeze({ name: "locale", label: "Locale" }),
    Object.freeze({ name: "revision", label: "Revision", kind: "json" }),
    Object.freeze({ name: "lifecycleState", label: "Lifecycle state" }),
    Object.freeze({ name: "subject", label: "Subject" }),
    Object.freeze({ name: "text", label: "Text body" }),
    Object.freeze({ name: "html", label: "HTML body", kind: "json" }),
  ]),
} as const satisfies DeliveryPathFormDefinition);

export const NOTIFICATION_TEMPLATE_DISABLE_FORM = Object.freeze({
  operationId: "notificationTemplate.disable",
  title: "Disable notification template",
  pathFields: Object.freeze([
    Object.freeze({ name: "templateId", label: "Notification template identifier" }),
  ]),
  bodyFields: Object.freeze([]),
} as const satisfies DeliveryPathFormDefinition);

function requiredString(formData: FormData, name: string) {
  const value = formData.get(name);
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${name} is required.`);
  }
  return value.trim();
}

function WebhookPathQueryForm(props: Readonly<{
  operationId: "webhookSubscription.read" | "webhookSubscription.inspect";
  title: string;
  errorId?: string;
  onQuery?: AdminQuerySubmit;
  translator: AdminTranslator;
}>) {
  const submit = props.onQuery === undefined
    ? undefined
    : (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        const subscriptionId = requiredString(
          new FormData(event.currentTarget),
          "subscriptionId",
        );
        void props.onQuery!(props.operationId, {
          path: Object.freeze({ subscriptionId }),
        });
      };
  const formId = `admin-query-${props.operationId.replaceAll(".", "-")}`;
  return (
    <form
      onSubmit={submit}
      aria-labelledby={`${formId}-title`}
      aria-describedby={props.errorId}
    >
      <h3 id={`${formId}-title`}>{props.title}</h3>
      <label htmlFor={`${formId}-subscriptionId`}>
        {props.translator.translate("field.webhookSubscriptionId")}
      </label>
      <input
        id={`${formId}-subscriptionId`}
        name="subscriptionId"
        required
      />
      <button type="submit">
        {props.translator.translate("form.submit", { title: props.title })}
      </button>
    </form>
  );
}

export function WebhookAdministrationForms(props: Readonly<{
  canManage: boolean;
  availableOperations?: ReadonlySet<string>;
  errorId?: string;
  onQuery?: AdminQuerySubmit;
  onSubmit?: AdminFormSubmit;
  translator?: AdminTranslator;
}>) {
  const translator = props.translator ?? ENGLISH_ADMIN_TRANSLATOR;
  const canUse = (operation: string) => props.availableOperations?.has(operation) ?? true;
  return (
    <>
      {WEBHOOK_QUERY_CONTROL_OPERATION_IDS.filter(canUse).map((operationId) => (
        <WebhookPathQueryForm
          key={operationId}
          operationId={operationId}
          title={translator.translate(
            operationId === WEBHOOK_READ_OPERATION_ID
              ? "delivery.readWebhookSubscription"
              : "delivery.inspectWebhookDeliveries",
          )}
          onQuery={props.onQuery}
          errorId={props.errorId}
          translator={translator}
        />
      ))}
      {props.canManage && (
        <>
          {WEBHOOK_PATH_CONTROL_FORMS.filter(({ operationId }) => canUse(operationId)).map((form) => (
            <PathMutationForm
              key={form.operationId}
              {...form}
              title={translator.translate(
                form.operationId === WEBHOOK_ROTATE_FORM.operationId
                  ? "delivery.rotateWebhookSecret"
                  : "delivery.testWebhookSubscription",
              )}
              onSubmit={props.onSubmit}
              errorId={props.errorId}
              translator={translator}
            />
          ))}
        </>
      )}
    </>
  );
}

export function DeadLetterReplayForm(props: Readonly<{
  errorId?: string;
  onSubmit?: AdminFormSubmit;
  translator?: AdminTranslator;
}>) {
  const translator = props.translator ?? ENGLISH_ADMIN_TRANSLATOR;
  const submit = props.onSubmit === undefined
    ? undefined
    : (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        const formData = new FormData(event.currentTarget);
        const input: OperationInput = Object.freeze({
          path: Object.freeze({ eventId: requiredString(formData, "eventId") }),
          body: Object.freeze({}),
        });
        void props.onSubmit!(DEAD_LETTER_REPLAY_OPERATION_ID, input);
      };
  return (
    <form
      onSubmit={submit}
      aria-labelledby="admin-form-dead-letter-replay-title"
      aria-describedby={props.errorId}
    >
      <h3 id="admin-form-dead-letter-replay-title">
        {translator.translate("delivery.replayDeadLetter")}
      </h3>
      <label htmlFor="admin-form-dead-letter-replay-eventId">
        {translator.translate("field.deadLetterEventId")}
      </label>
      <input
        id="admin-form-dead-letter-replay-eventId"
        name="eventId"
        required
      />
      <label>
        <input name="confirmed" type="checkbox" required />
        {translator.translate("delivery.confirmReplay")}
      </label>
      <button type="submit">
        {translator.translate("delivery.replayDeadLetter")}
      </button>
    </form>
  );
}

export function NotificationTemplateDisableForm(props: Readonly<{
  errorId?: string;
  onSubmit?: AdminFormSubmit;
  translator?: AdminTranslator;
}>) {
  const translator = props.translator ?? ENGLISH_ADMIN_TRANSLATOR;
  return <PathMutationForm
    {...NOTIFICATION_TEMPLATE_DISABLE_FORM}
    title={translator.translate("delivery.disableNotificationTemplate")}
    onSubmit={props.onSubmit}
    errorId={props.errorId}
    translator={translator}
  />;
}
