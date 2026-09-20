"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ReactNode } from "react";
import type { CoreOperationId, OperationInput } from "@reserbase/sdk";

import {
  createAdminNavigation,
  type AdminCapabilities,
  type AdminNavigationDefinition,
} from "./navigation.js";
import {
  type AdminCatalogOverrides,
  type AdminMessageKey,
  type AdminTranslator,
} from "./i18n/catalog.js";
import { createAdminTranslator } from "./i18n/resolve-locale.js";
import {
  CORE_ADMIN_PAGES,
  CoreAdminPage,
  type CoreAdminPageDefinition,
  type AdminPageState,
} from "./pages/core-pages.js";
import {
  AdminPublicClientError,
  createAdminPublicClient,
  type AdminMutation,
  type AdminPublicClient,
} from "./public-client.js";

export interface AdminClientSession {
  readonly authenticated: boolean;
  readonly principalId?: string;
  readonly organizationId?: string;
  readonly locale: string;
  readonly timeZone: string;
  readonly requestId: string;
  readonly capabilities: AdminCapabilities;
}

const NO_CAPABILITIES: AdminCapabilities = Object.freeze({});
const NO_EXTENSION_PAGES: readonly ExtensionAdminPageRegistration[] = Object.freeze([]);
const FIELD_MESSAGE_KEYS: Readonly<Record<string, AdminMessageKey>> = Object.freeze({
  "Additional scopes as JSON": "field.additionalScopesJson",
  "Approval requirement identifier": "field.approvalRequirementId",
  "Assigned scope identifiers as JSON": "field.assignedScopesJson",
  "Assignment requirement identifier": "field.assignmentRequirementId",
  "Booking identifier": "field.bookingId",
  "Capacity as JSON": "field.capacityJson",
  "Capacity state": "field.capacityState",
  "Complete schedule as JSON": "field.completeScheduleJson",
  "Credential identifier": "field.credentialId",
  "Credential label": "field.credentialLabel",
  "Client type": "field.clientType",
  "Default locale": "field.defaultLocale",
  "Display name": "field.displayName",
  "End instant": "field.endInstant",
  "Expiry instant": "field.expiryInstant",
  "Grant types as JSON": "field.grantTypesJson",
  "IANA timezone": "field.timeZone",
  "Inventory mode": "field.inventoryMode",
  "Membership identifier": "field.membershipId",
  "Membership state": "field.membershipState",
  "OAuth client identifier": "field.oauthClientId",
  "Occurrence identifier": "field.occurrenceId",
  "Offering identifier": "field.offeringId",
  "Offering state": "field.offeringState",
  "Owner identifier": "field.ownerId",
  "Owner kind (resources or offerings)": "field.ownerKind",
  "Overlap seconds": "field.overlapSeconds",
  "Ownership as JSON": "field.ownershipJson",
  "Parent scope identifier": "field.parentScopeId",
  "Positive permission identifiers as JSON": "field.permissionsJson",
  "Price definition as JSON": "field.priceJson",
  "Primary scope identifier": "field.primaryScopeId",
  "Principal identifier": "field.principalId",
  "Resource identifier": "field.resourceId",
  "Resource selections as JSON": "field.resourceSelectionsJson",
  "Resource state": "field.resourceState",
  "Redirect URIs as JSON": "field.redirectUrisJson",
  "Roles as JSON": "field.rolesJson",
  "Scope identifier": "field.scopeId",
  "Scope kind": "field.scopeKind",
  "Scopes as JSON": "field.scopesJson",
  "Session identifier": "field.sessionId",
  "Signing key identifier": "field.signingKeyId",
  "Service identifier": "field.serviceId",
  "Service state": "field.serviceState",
  "Start instant": "field.startInstant",
  "Subject kind": "field.subjectKind",
  Visibility: "field.visibility",
});

function localizeField<T extends Readonly<{ label: string }>>(
  field: T,
  translator: AdminTranslator,
): T {
  const key = FIELD_MESSAGE_KEYS[field.label];
  if (key === undefined) {
    throw new TypeError("Administration field catalog key is missing.");
  }
  return Object.freeze({
    ...field,
    label: translator.translate(key),
  });
}

function pageMessageKey(
  page: CoreAdminPageDefinition,
  suffix: "label" | "description" | "formTitle",
) {
  return `page.${page.id}.${suffix}` as AdminMessageKey;
}

function localizeCorePage(
  page: CoreAdminPageDefinition,
  translator: AdminTranslator,
): CoreAdminPageDefinition {
  return Object.freeze({
    ...page,
    label: translator.translate(pageMessageKey(page, "label")),
    description: translator.translate(pageMessageKey(page, "description")),
    ...(page.form === undefined ? {} : { form: Object.freeze({
      ...page.form,
      title: translator.translate(pageMessageKey(page, "formTitle")),
      fields: Object.freeze(page.form.fields.map((field) => (
        localizeField(field, translator)
      ))),
    }) }),
    ...(page.pathForm === undefined ? {} : { pathForm: Object.freeze({
      ...page.pathForm,
      title: translator.translate(pageMessageKey(page, "formTitle")),
      pathFields: Object.freeze(page.pathForm.pathFields.map((field) => (
        localizeField(field, translator)
      ))),
      bodyFields: Object.freeze(page.pathForm.bodyFields.map((field) => (
        localizeField(field, translator)
      ))),
    }) }),
  });
}

export interface ExtensionAdminPageRegistration {
  readonly id: string;
  readonly extensionName: string;
  readonly name: string;
  readonly label: string;
  readonly path: string;
  readonly capability: string;
  readonly render: (input: Readonly<{
    client: AdminPublicClient;
    session: AdminClientSession;
  }>) => ReactNode;
}

function extensionPageDefinitions(
  pages: readonly ExtensionAdminPageRegistration[],
): readonly AdminNavigationDefinition[] {
  const ids = new Set<string>();
  const paths = new Set<string>();
  const coreIds = new Set<string>(CORE_ADMIN_PAGES.map(({ id }) => id));
  return Object.freeze(pages.map((page) => {
    if (
      typeof page.extensionName !== "string"
      || page.extensionName.length === 0
      || typeof page.name !== "string"
      || page.name.length === 0
      || page.id !== `extension.${page.extensionName}.${page.name}`
      || typeof page.label !== "string"
      || page.label.length === 0
      || typeof page.capability !== "string"
      || page.capability.length === 0
      || !page.path.startsWith(`/extensions/${page.extensionName}/`)
      || page.path.endsWith("/")
      || typeof page.render !== "function"
      || coreIds.has(page.id)
      || ids.has(page.id)
      || paths.has(page.path)
    ) {
      throw new TypeError("Extension administration page is invalid.");
    }
    ids.add(page.id);
    paths.add(page.path);
    return Object.freeze({
      id: page.id,
      label: page.label,
      segment: page.name,
      path: page.path,
      capability: page.capability,
    });
  }));
}

function browserApiBaseUrl(value: string) {
  if (!value.startsWith("/")) return value;
  const origin = typeof window === "undefined"
    ? "http://localhost"
    : window.location.origin;
  return new URL(value, origin).href;
}

function failure(error: unknown): AdminPageState {
  if (error instanceof AdminPublicClientError) {
    return Object.freeze({
      status: "error",
      code: error.code,
      requestId: error.requestId,
      retryable: error.retryable,
    });
  }
  return Object.freeze({
    status: "error",
    code: "ADMIN_CLIENT_FAILURE",
    requestId: "unknown",
    retryable: false,
  });
}

export function AdminApp(props: Readonly<{
  apiBaseUrl: string;
  mountPath: string;
  currentPath: string;
  session: AdminClientSession;
  csrfToken?: string;
  initialState?: AdminPageState;
  extensionPages?: readonly ExtensionAdminPageRegistration[];
  organizationDefaultLocale?: string;
  catalogOverrides?: AdminCatalogOverrides;
}>) {
  const capabilities = props.session.authenticated
    ? props.session.capabilities
    : NO_CAPABILITIES;
  const extensionPages = props.extensionPages ?? NO_EXTENSION_PAGES;
  const translator = useMemo(() => createAdminTranslator({
    userLocale: props.session.locale,
    ...(props.organizationDefaultLocale === undefined
      ? {}
      : { organizationDefaultLocale: props.organizationDefaultLocale }),
    ...(props.catalogOverrides === undefined
      ? {}
      : { overrides: props.catalogOverrides }),
  }), [
    props.catalogOverrides,
    props.organizationDefaultLocale,
    props.session.locale,
  ]);
  const corePages = useMemo(() => Object.freeze(CORE_ADMIN_PAGES.map((page) => (
    localizeCorePage(page, translator)
  ))), [translator]);
  const navigation = useMemo(() => createAdminNavigation({
    mountPath: props.mountPath,
    capabilities,
    definitions: [
      ...corePages,
      ...extensionPageDefinitions(extensionPages),
    ],
  }), [capabilities, corePages, extensionPages, props.mountPath]);
  const currentItem = navigation.find(({ href }) => href === props.currentPath)
    ?? (props.currentPath === props.mountPath ? navigation[0] : undefined);
  const page = corePages.find(({ id }) => id === currentItem?.id);
  const extensionPage = extensionPages.find(({ id }) => id === currentItem?.id);
  const ExtensionPage = extensionPage?.render;
  const client = useMemo(() => createAdminPublicClient({
    apiBaseUrl: browserApiBaseUrl(props.apiBaseUrl),
    ...(props.session.organizationId === undefined
      ? {}
      : { organizationId: props.session.organizationId }),
    ...(props.csrfToken === undefined ? {} : { csrfToken: props.csrfToken }),
  }), [props.apiBaseUrl, props.csrfToken, props.session.organizationId]);
  const [state, setState] = useState<AdminPageState>(
    props.initialState ?? Object.freeze({ status: "loading" }),
  );
  const mutations = useRef(new Map<string, Readonly<{
    fingerprint: string;
    mutation: AdminMutation;
  }>>());
  const retry = useRef<() => Promise<void>>(async () => {});

  const load = useCallback(async () => {
    if (page === undefined) return;
    if (page.queryOperation === undefined) {
      setState(Object.freeze({ status: "ready" }));
      return;
    }
    setState(Object.freeze({ status: "loading" }));
    try {
      const data = await client.query(page.queryOperation);
      setState(Object.freeze({
        status: "ready",
        ...(data === undefined ? {} : { data }),
      }));
    } catch (error) {
      setState(failure(error));
    }
  }, [client, page]);

  const submit = useCallback(async (
    operationId: CoreOperationId,
    input: OperationInput,
  ) => {
    const fingerprint = JSON.stringify(input);
    const existing = mutations.current.get(operationId);
    const mutation = existing?.fingerprint === fingerprint
      ? existing.mutation
      : client.createMutation(operationId);
    mutations.current.set(operationId, Object.freeze({ fingerprint, mutation }));
    retry.current = () => submit(operationId, input);
    setState(Object.freeze({ status: "loading" }));
    try {
      const data = await mutation.submit(input);
      mutations.current.delete(operationId);
      retry.current = load;
      setState(Object.freeze({
        status: "ready",
        ...(data === undefined ? {} : { data }),
      }));
    } catch (error) {
      setState(failure(error));
    }
  }, [client, load]);

  useEffect(() => {
    retry.current = load;
    if (props.initialState === undefined) void load();
  }, [load, props.initialState]);

  return (
    <main data-reserbase-admin="core">
      <header>
        <h1>{translator.translate("admin.title")}</h1>
        <p>{translator.translate("admin.context", {
          locale: props.session.locale,
          timeZone: props.session.timeZone,
        })}</p>
      </header>
      {navigation.length === 0 ? (
        <p role="status">{translator.translate("admin.empty")}</p>
      ) : (
        <div>
          <nav aria-label={translator.translate("admin.navigation")}>
            <ul>
              {navigation.map((item) => (
                <li key={item.id}>
                  <a
                    href={item.href}
                    aria-current={item.id === currentItem?.id ? "page" : undefined}
                  >
                    {item.label}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
          {page === undefined && extensionPage === undefined ? (
            <p role="alert">{translator.translate("admin.pageUnavailable")}</p>
          ) : page !== undefined ? (
            <CoreAdminPage
              page={page}
              capabilities={capabilities}
              state={state}
              onRetry={() => void retry.current()}
              onSubmit={submit}
              translator={translator}
            />
          ) : ExtensionPage !== undefined ? (
            <ExtensionPage client={client} session={props.session} />
          ) : null}
        </div>
      )}
    </main>
  );
}
