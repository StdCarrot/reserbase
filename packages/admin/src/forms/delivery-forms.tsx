import type { FormEvent } from "react";

import type { OperationInput } from "@reserbase/sdk";

import type {
  AdminFormSubmit,
  CoreFormDefinition,
} from "./core-forms.js";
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

function requiredString(formData: FormData, name: string) {
  const value = formData.get(name);
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${name} is required.`);
  }
  return value.trim();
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
        void props.onSubmit!("deadLetter.replay", input);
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
