import type { CoreOperationId, JsonValue } from "@reserbase/sdk";

import {
  CoreMutationForm,
  PathMutationForm,
  PolicyOverrideForm,
  type AdminFormSubmit,
  type AdminQuerySubmit,
  type CoreFormDefinition,
} from "../forms/core-forms.js";
import {
  hasAdminPageCapability,
  type AdminCapabilities,
  type AdminCapability,
  type AdminNavigationDefinition,
} from "../navigation.js";
import {
  ENGLISH_ADMIN_TRANSLATOR,
} from "../i18n/resolve-locale.js";
import type { AdminTranslator } from "../i18n/catalog.js";
import { IDENTITY_ADMIN_PAGES } from "./identity-pages.js";
import { DELIVERY_ADMIN_PAGES } from "./delivery-pages.js";
import {
  DeadLetterReplayForm,
  DEAD_LETTER_REPLAY_OPERATION_ID,
  NotificationTemplateDisableForm,
  NOTIFICATION_TEMPLATE_DISABLE_FORM,
  WEBHOOK_PATH_CONTROL_FORMS,
  WEBHOOK_QUERY_CONTROL_OPERATION_IDS,
  WebhookAdministrationForms,
} from "../forms/delivery-forms.js";

export type CoreAdminPageId =
  | "organization"
  | "scopes"
  | "memberships"
  | "resources"
  | "services"
  | "offerings"
  | "schedules"
  | "occurrences"
  | "bookings"
  | "approvals"
  | "assignments"
  | "audit"
  | "users"
  | "sessions"
  | "credentials"
  | "oauth-clients"
  | "signing-keys"
  | "multi-factor"
  | "waitlists"
  | "webhooks"
  | "payments"
  | "refunds"
  | "notification-templates"
  | "provider-state"
  | "dead-letters";

export interface CoreAdminPageDefinition extends AdminNavigationDefinition {
  readonly id: CoreAdminPageId;
  readonly description: string;
  readonly queryOperation?: CoreOperationId;
  readonly manageCapability?: AdminCapability;
  readonly form?: CoreFormDefinition;
  readonly pathForm?: Readonly<{
    operationId: CoreOperationId;
    title: string;
    pathFields: readonly Readonly<{ name: string; label: string }>[];
    bodyFields: CoreFormDefinition["fields"];
  }>;
}

const bookingListPage = {
  id: "bookings", label: "Bookings", segment: "bookings",
  capability: "bookingRead", alternativeCapability: "bookingManage",
  description: "Bookings, lifecycle state, and committed assignments.",
  queryOperation: "booking.list",
} as const satisfies CoreAdminPageDefinition;

const pages: readonly CoreAdminPageDefinition[] = [
  {
    id: "organization", label: "Organization", segment: "organization",
    capability: "organizationRead", manageCapability: "organizationManage",
    description: "Organization defaults and public profile.",
    queryOperation: "organization.read",
    form: {
      operationId: "organization.update", title: "Update organization",
      fields: [
        { name: "displayName", label: "Display name" },
      ],
    },
  },
  {
    id: "scopes", label: "Scopes and policies", segment: "scopes",
    capability: "scopeRead", manageCapability: "scopeManage",
    description: "Organization scope tree and resolved policy sources.",
    queryOperation: "scope.list",
    form: {
      operationId: "scope.create", title: "Create scope",
      fields: [
        { name: "scopeNodeId", label: "Scope identifier" },
        { name: "parentScopeNodeId", label: "Parent scope identifier", kind: "nullable-text", required: false },
        { name: "kind", label: "Scope kind" },
        { name: "displayName", label: "Display name" },
        { name: "state", label: "Lifecycle state" },
      ],
    },
  },
  {
    id: "memberships", label: "Memberships", segment: "memberships",
    capability: "membershipRead", manageCapability: "membershipManage",
    description: "Organization roles, scope assignments, and positive grants.",
    queryOperation: "membership.list",
    form: {
      operationId: "membership.create", title: "Create membership",
      fields: [
        { name: "membershipId", label: "Membership identifier" },
        { name: "principalId", label: "Principal identifier" },
        { name: "roles", label: "Roles as JSON", kind: "json" },
        { name: "assignedScopeNodeIds", label: "Assigned scope identifiers as JSON", kind: "json" },
        { name: "permissionIds", label: "Positive permission identifiers as JSON", kind: "json" },
        { name: "state", label: "Membership state" },
      ],
    },
  },
  {
    id: "resources", label: "Resources", segment: "resources",
    capability: "catalogRead", manageCapability: "catalogManage",
    description: "People, rooms, assets, pools, and capacity.",
    queryOperation: "resource.list",
    form: {
      operationId: "resource.create", title: "Create resource",
      fields: [
        { name: "resourceId", label: "Resource identifier" },
        { name: "primaryScopeNodeId", label: "Primary scope identifier" },
        { name: "additionalScopeNodeIds", label: "Additional scopes as JSON", kind: "json" },
        { name: "displayName", label: "Display name" },
        { name: "capacity", label: "Capacity as JSON", kind: "json" },
        { name: "ownership", label: "Ownership as JSON", kind: "json" },
        { name: "state", label: "Resource state" },
      ],
    },
  },
  {
    id: "services", label: "Services", segment: "services",
    capability: "catalogRead", manageCapability: "catalogManage",
    description: "Bookable service definitions.", queryOperation: "service.list",
    form: {
      operationId: "service.create", title: "Create service",
      fields: [
        { name: "serviceId", label: "Service identifier" },
        { name: "displayName", label: "Display name" },
        { name: "state", label: "Service state" },
      ],
    },
  },
  {
    id: "offerings", label: "Offerings", segment: "offerings",
    capability: "catalogRead", manageCapability: "catalogManage",
    description: "Scope-bound inventory and booking configuration.",
    queryOperation: "serviceOffering.list",
    form: {
      operationId: "serviceOffering.create", title: "Create offering",
      fields: [
        { name: "serviceOfferingId", label: "Offering identifier" },
        { name: "serviceId", label: "Service identifier" },
        { name: "scopeNodeId", label: "Scope identifier" },
        { name: "displayName", label: "Display name" },
        { name: "inventoryMode", label: "Inventory mode" },
        { name: "ownership", label: "Ownership as JSON", kind: "json" },
        { name: "visibility", label: "Visibility" },
        { name: "priceDefinition", label: "Price definition as JSON", kind: "json" },
        { name: "state", label: "Offering state" },
      ],
    },
  },
  {
    id: "schedules", label: "Schedules", segment: "schedules",
    capability: "scheduleRead", manageCapability: "scheduleManage",
    description: "Recurring operating rules and dated exceptions.",
    pathForm: {
      operationId: "schedule.replace", title: "Replace schedule",
      pathFields: [
        { name: "ownerKind", label: "Owner kind (resources or offerings)" },
        { name: "ownerId", label: "Owner identifier" },
      ],
      bodyFields: [{ name: "schedule", label: "Complete schedule as JSON", kind: "json" }],
    },
  },
  {
    id: "occurrences", label: "Occurrences", segment: "occurrences",
    capability: "occurrenceRead", manageCapability: "occurrenceManage",
    description: "Published fixed sessions and capacity.",
    queryOperation: "occurrence.list",
    form: {
      operationId: "occurrence.create", title: "Create occurrence",
      fields: [
        { name: "occurrenceId", label: "Occurrence identifier" },
        { name: "serviceOfferingId", label: "Offering identifier" },
        { name: "scopeNodeId", label: "Scope identifier" },
        { name: "startInstant", label: "Start instant" },
        { name: "endInstant", label: "End instant" },
        { name: "timeZone", label: "IANA timezone" },
        { name: "capacityState", label: "Capacity state" },
        { name: "capacity", label: "Capacity as JSON", kind: "json" },
      ],
    },
  },
  bookingListPage,
  {
    id: "approvals", label: "Approvals", segment: "approvals",
    capability: "bookingApprove", description: "Pending booking approvals.",
    queryOperation: "booking.list",
    pathForm: {
      operationId: "booking.approve", title: "Approve booking",
      pathFields: [{ name: "bookingId", label: "Booking identifier" }],
      bodyFields: [
        { name: "requirementId", label: "Approval requirement identifier" },
        { name: "resourceSelections", label: "Resource selections as JSON", kind: "json" },
      ],
    },
  },
  {
    id: "assignments", label: "Assignments", segment: "assignments",
    capability: "bookingAssign", description: "Manual and deferred assignments.",
    queryOperation: "booking.list",
    pathForm: {
      operationId: "booking.assign", title: "Assign booking resources",
      pathFields: [{ name: "bookingId", label: "Booking identifier" }],
      bodyFields: [
        { name: "requirementId", label: "Assignment requirement identifier" },
        { name: "resourceSelections", label: "Resource selections as JSON", kind: "json" },
      ],
    },
  },
  {
    id: "audit", label: "Audit history", segment: "audit",
    capability: "auditRead", description: "Append-only security and booking history.",
    queryOperation: "audit.list",
  },
  ...IDENTITY_ADMIN_PAGES,
  ...DELIVERY_ADMIN_PAGES,
] as const;

function freezePage(page: CoreAdminPageDefinition): CoreAdminPageDefinition {
  return Object.freeze({
    ...page,
    ...(page.form === undefined ? {} : { form: Object.freeze({
      ...page.form,
      fields: Object.freeze(page.form.fields.map((field) => Object.freeze(field))),
    }) }),
    ...(page.pathForm === undefined ? {} : { pathForm: Object.freeze({
      ...page.pathForm,
      pathFields: Object.freeze(page.pathForm.pathFields.map((field) => (
        Object.freeze(field)
      ))),
      bodyFields: Object.freeze(page.pathForm.bodyFields.map((field) => (
        Object.freeze(field)
      ))),
    }) }),
  });
}

export const CORE_ADMIN_PAGES: readonly CoreAdminPageDefinition[] = Object.freeze(
  pages.map(freezePage),
);

export function coreAdminPageOperations(
  page: CoreAdminPageDefinition,
  capabilities: AdminCapabilities,
  availableOperations?: ReadonlySet<string>,
): ReadonlySet<CoreOperationId> {
  const operations = new Set<CoreOperationId>();
  const add = (operation: CoreOperationId | undefined) => {
    if (operation !== undefined && (availableOperations?.has(operation) ?? true)) operations.add(operation);
  };
  if (!hasAdminPageCapability(page, capabilities)) return operations;
  if (page.queryOperation !== bookingListPage.queryOperation || hasAdminPageCapability(bookingListPage, capabilities)) {
    add(page.queryOperation);
  }
  const canManage = page.manageCapability === undefined || capabilities[page.manageCapability] === true;
  if (canManage) {
    add(page.form?.operationId);
    add(page.pathForm?.operationId);
  }
  if (page.id === "webhooks") {
    WEBHOOK_QUERY_CONTROL_OPERATION_IDS.forEach(add);
    if (canManage) WEBHOOK_PATH_CONTROL_FORMS.forEach(({ operationId }) => add(operationId));
  }
  if (page.id === "scopes" && capabilities.policyManage === true) add("policy.putOverride");
  if (page.id === "dead-letters" && capabilities.deadLetterManage === true) add(DEAD_LETTER_REPLAY_OPERATION_ID);
  if (page.id === "notification-templates" && capabilities.notificationManage === true) {
    add(NOTIFICATION_TEMPLATE_DISABLE_FORM.operationId);
  }
  return operations;
}

export type AdminPageState =
  | Readonly<{ status: "loading" }>
  | Readonly<{
      status: "error";
      code: string;
      requestId: string;
      retryable: boolean;
    }>
  | Readonly<{
      status: "one-time-secret";
      resource: JsonValue;
      secret: string | null;
    }>
  | Readonly<{ status: "ready"; data?: JsonValue; listCursors?: readonly (string | undefined)[] }>;

export function CoreAdminPage(props: Readonly<{
  page: CoreAdminPageDefinition;
  capabilities: AdminCapabilities;
  availableOperations?: ReadonlySet<string>;
  state: AdminPageState;
  onRetry?: () => void;
  onListPage?: (cursors: readonly (string | undefined)[]) => void;
  onQuery?: AdminQuerySubmit;
  onSubmit?: AdminFormSubmit;
  translator?: AdminTranslator;
}>) {
  const translator = props.translator ?? ENGLISH_ADMIN_TRANSLATOR;
  const operations = coreAdminPageOperations(props.page, props.capabilities, props.availableOperations);
  const canManage = props.page.manageCapability === undefined || props.capabilities[props.page.manageCapability] === true;
  const queryOperation = props.page.queryOperation;
  const listCursors = props.state.status === "ready" && queryOperation !== undefined && operations.has(queryOperation)
    ? props.state.listCursors ?? [undefined]
    : undefined;
  const data = props.state.status === "ready" ? props.state.data : undefined;
  const nextCursor = typeof data === "object" && data !== null && !Array.isArray(data)
    && "nextCursor" in data && typeof data.nextCursor === "string" ? data.nextCursor : undefined;
  const canUse = (operation: CoreOperationId) => operations.has(operation);
  return (
    <section aria-labelledby="admin-page-title">
      <h2 id="admin-page-title">{props.page.label}</h2>
      <p>{props.page.description}</p>
      {props.state.status === "loading" && (
        <p aria-live="polite">{translator.translate("admin.loading")}</p>
      )}
      {props.state.status === "error" && (
        <div id="admin-operation-error" role="alert">
          <p>{translator.translate("admin.errorCodeLabel")}: <code>{props.state.code}</code></p>
          <p>{translator.translate("admin.requestLabel")}: <code>{props.state.requestId}</code></p>
          {props.state.retryable && (
            <button type="button" onClick={props.onRetry}>
              {translator.translate("admin.retry")}
            </button>
          )}
        </div>
      )}
      {props.state.status === "ready" && props.state.data !== undefined && (
        <pre aria-label={translator.translate("admin.publicApiResult", {
          page: props.page.label,
        })}>
          {JSON.stringify(props.state.data, null, 2)}
        </pre>
      )}
      {listCursors !== undefined && props.onListPage !== undefined && (
        <>
          {listCursors.length > 1 && (
            <button type="button" onClick={() => props.onListPage!(listCursors.slice(0, -1))}>
              {translator.translate("admin.previousPage")}
            </button>
          )}
          {nextCursor !== undefined && (
            <button type="button" onClick={() => props.onListPage!([...listCursors, nextCursor])}>
              {translator.translate("admin.nextPage")}
            </button>
          )}
        </>
      )}
      {props.state.status === "one-time-secret" && (
        <pre
          data-reserbase-one-time-secret="true"
          aria-label={translator.translate("admin.publicApiResult", {
            page: props.page.label,
          })}
        >
          {JSON.stringify({
            resource: props.state.resource,
            secret: props.state.secret,
          }, null, 2)}
        </pre>
      )}
      <fieldset disabled={props.state.status === "loading"} style={{ border: 0, margin: 0, padding: 0 }}>
        {canManage && props.page.form !== undefined && canUse(props.page.form.operationId) && (
          <CoreMutationForm
            definition={props.page.form}
            onSubmit={props.onSubmit}
            errorId={props.state.status === "error" ? "admin-operation-error" : undefined}
            translator={translator}
          />
        )}
        {canManage && props.page.pathForm !== undefined && canUse(props.page.pathForm.operationId) && (
          <PathMutationForm
            {...props.page.pathForm}
            onSubmit={props.onSubmit}
            errorId={props.state.status === "error" ? "admin-operation-error" : undefined}
            translator={translator}
          />
        )}
        {props.page.id === "scopes"
          && props.capabilities.policyManage === true
          && canUse("policy.putOverride")
          && <PolicyOverrideForm
            onSubmit={props.onSubmit}
            errorId={props.state.status === "error" ? "admin-operation-error" : undefined}
            translator={translator}
          />}
        {props.page.id === "webhooks" && (
          <WebhookAdministrationForms
            canManage={canManage}
            availableOperations={operations}
            onQuery={props.onQuery}
            onSubmit={props.onSubmit}
            errorId={props.state.status === "error" ? "admin-operation-error" : undefined}
            translator={translator}
          />
        )}
        {props.page.id === "dead-letters"
          && props.capabilities.deadLetterManage === true
          && canUse("deadLetter.replay")
          && <DeadLetterReplayForm
            onSubmit={props.onSubmit}
            errorId={props.state.status === "error" ? "admin-operation-error" : undefined}
            translator={translator}
          />}
        {props.page.id === "notification-templates"
          && props.capabilities.notificationManage === true
          && canUse("notificationTemplate.disable")
          && <NotificationTemplateDisableForm
            onSubmit={props.onSubmit}
            errorId={props.state.status === "error" ? "admin-operation-error" : undefined}
            translator={translator}
          />}
      </fieldset>
    </section>
  );
}
