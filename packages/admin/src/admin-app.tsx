"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ReactNode, Ref } from "react";
import { flushSync } from "react-dom";
import { canonicalMountPath, type CoreOperationId, type OperationInput } from "@reserbase/sdk";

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
  coreAdminPageOperations,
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
  "Endpoint URL": "field.endpointUrl",
  "Event type": "field.eventType",
  "Event types as JSON": "field.eventTypesJson",
  "Expiry instant": "field.expiryInstant",
  "Grant types as JSON": "field.grantTypesJson",
  "IANA timezone": "field.timeZone",
  "HTML body": "field.htmlBody",
  "Inventory mode": "field.inventoryMode",
  "Membership identifier": "field.membershipId",
  "Membership state": "field.membershipState",
  "Lifecycle state": "field.lifecycleState",
  Locale: "field.locale",
  "OAuth client identifier": "field.oauthClientId",
  "Occurrence identifier": "field.occurrenceId",
  "Notification template identifier": "field.notificationTemplateId",
  "Offering identifier": "field.offeringId",
  "Offering state": "field.offeringState",
  "Owner identifier": "field.ownerId",
  "Owner kind (resources or offerings)": "field.ownerKind",
  "Overlap seconds": "field.overlapSeconds",
  "Ownership as JSON": "field.ownershipJson",
  "Parent scope identifier": "field.parentScopeId",
  "Positive permission identifiers as JSON": "field.permissionsJson",
  "Payment intent identifier": "field.paymentIntentId",
  "Price definition as JSON": "field.priceJson",
  "Primary scope identifier": "field.primaryScopeId",
  "Principal identifier": "field.principalId",
  "Resource identifier": "field.resourceId",
  "Resource selections as JSON": "field.resourceSelectionsJson",
  "Resource state": "field.resourceState",
  "Redirect URIs as JSON": "field.redirectUrisJson",
  "Refund intent identifier": "field.refundIntentId",
  Revision: "field.revision",
  "Roles as JSON": "field.rolesJson",
  "Scope identifier": "field.scopeId",
  "Scope kind": "field.scopeKind",
  "Scopes as JSON": "field.scopesJson",
  "Session identifier": "field.sessionId",
  "Signing key identifier": "field.signingKeyId",
  "Service identifier": "field.serviceId",
  "Service state": "field.serviceState",
  "Start instant": "field.startInstant",
  Subject: "field.subject",
  "Subject kind": "field.subjectKind",
  "Text body": "field.textBody",
  "Waitlist entry identifier": "field.waitlistEntryId",
  "Webhook subscription identifier": "field.webhookSubscriptionId",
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
    apiBaseUrl: string;
    client: AdminPublicClient;
    session: AdminClientSession;
    /** Supplied by AdminApp to check direct API requests and their results. */
    verifySession?: () => boolean;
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
    canonicalMountPath(page.path);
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
  return new URL(canonicalMountPath(value), origin).href;
}

function failure(
  error: unknown,
  allowRetry = true,
): AdminPageState {
  if (error instanceof AdminPublicClientError) {
    return Object.freeze({
      status: "error",
      code: error.code,
      requestId: error.requestId,
      retryable: allowRetry && error.retryable,
    });
  }
  return Object.freeze({
    status: "error",
    code: "ADMIN_CLIENT_FAILURE",
    requestId: "unknown",
    retryable: false,
  });
}

function oneTimeSecretState(data: unknown): AdminPageState {
  if (
    typeof data !== "object"
    || data === null
    || Array.isArray(data)
    || Object.keys(data).sort().join(",") !== "resource,secret"
    || !("resource" in data)
    || !("secret" in data)
    || (
      typeof data.secret !== "string"
      && data.secret !== null
    )
  ) {
    return Object.freeze({
      status: "error",
      code: "INVALID_ONE_TIME_SECRET_RESULT",
      requestId: "unknown",
      retryable: false,
    });
  }
  return Object.freeze({
    status: "one-time-secret",
    resource: data.resource as import("@reserbase/sdk").JsonValue,
    secret: data.secret,
  });
}

export type AdminAppProps = Readonly<{
  apiBaseUrl: string;
  mountPath: string;
  currentPath: string;
  session: AdminClientSession;
  csrfToken?: string;
  /** Browser-readable proof cookie rotated with the mounted session. */
  csrfCookieName?: string;
  csrfHeaderName?: string;
  availableOperations?: readonly string[];
  initialState?: Exclude<AdminPageState, { status: "one-time-secret" }>;
  extensionPages?: readonly ExtensionAdminPageRegistration[];
  organizationDefaultLocale?: string;
  catalogOverrides?: AdminCatalogOverrides;
}>;

function browserCookie(name: string): string | undefined {
  for (const entry of document.cookie.split(";")) {
    const separator = entry.indexOf("=");
    if (separator < 1 || entry.slice(0, separator).trim() !== name) continue;
    const value = entry.slice(separator + 1).trim();
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return undefined;
}

export function AdminAppClient(props: AdminAppProps) {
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
  const { csrfCookieName, csrfToken, initialState, ...mount } = props;
  const view = useRef<HTMLElement | null>(null);
  const activeProof = useRef({ csrfCookieName, csrfToken });
  const invalidated = useRef(false);
  const [lifecycle, setLifecycle] = useState<"initial" | "suspended" | "restored" | "invalidated">("initial");
  const verifySession = useCallback(() => {
    if (invalidated.current || activeProof.current.csrfCookieName !== csrfCookieName
      || activeProof.current.csrfToken !== csrfToken) return false;
    if (csrfCookieName === undefined || browserCookie(csrfCookieName) === csrfToken) return true;
    invalidated.current = true;
    if (view.current !== null) view.current.hidden = true;
    setLifecycle("invalidated");
    return false;
  }, [csrfCookieName, csrfToken]);

  useLayoutEffect(() => {
    activeProof.current = { csrfCookieName, csrfToken };
    if (!verifySession()) return;
    const checkVisible = () => {
      if (document.visibilityState === "visible") verifySession();
    };
    const checkCookie = (event: CookieChangeEvent) => {
      if ([...event.changed, ...event.deleted].some(({ name }) => name === csrfCookieName)) verifySession();
    };
    const suspend = (event: PageTransitionEvent) => {
      if (!event.persisted || invalidated.current) return;
      // Remove results, drafts and one-time secrets before the document freezes.
      flushSync(() => setLifecycle("suspended"));
    };
    const restore = (event: PageTransitionEvent) => {
      if (verifySession() && event.persisted) setLifecycle("restored");
    };
    const cookieStore = csrfCookieName === undefined ? undefined : window.cookieStore;
    document.addEventListener("visibilitychange", checkVisible);
    window.addEventListener("focus", verifySession);
    window.addEventListener("pagehide", suspend);
    window.addEventListener("pageshow", restore);
    cookieStore?.addEventListener("change", checkCookie);
    return () => {
      document.removeEventListener("visibilitychange", checkVisible);
      window.removeEventListener("focus", verifySession);
      window.removeEventListener("pagehide", suspend);
      window.removeEventListener("pageshow", restore);
      cookieStore?.removeEventListener("change", checkCookie);
    };
  }, [csrfCookieName, csrfToken, verifySession]);

  if (lifecycle === "suspended") return null;
  if (lifecycle === "invalidated") {
    return (
      <main key="invalidated" data-reserbase-admin="core" lang={translator.locale}>
        <h1>{translator.translate("admin.title")}</h1>
        <p role="status">{translator.translate("admin.sessionChanged")}</p>
        <button type="button" onClick={() => window.location.reload()}>{translator.translate("admin.reload")}</button>
      </main>
    );
  }
  return <AdminAppContent
    {...mount}
    {...(csrfToken === undefined ? {} : { csrfToken })}
    {...(lifecycle !== "initial" || initialState === undefined ? {} : { initialState })}
    translator={translator}
    view={view}
    verifySession={verifySession}
  />;
}

function AdminAppContent(props: Omit<AdminAppProps, "csrfCookieName"> & Readonly<{
  translator: AdminTranslator;
  view: Ref<HTMLElement>;
  verifySession: () => boolean;
}>) {
  const { translator, verifySession } = props;
  const capabilities = props.session.authenticated
    ? props.session.capabilities
    : NO_CAPABILITIES;
  const extensionPages = props.extensionPages ?? NO_EXTENSION_PAGES;
  const availableOperations = useMemo(() => props.availableOperations === undefined
    ? undefined
    : new Set(props.availableOperations), [props.availableOperations]);
  const corePages = useMemo(() => Object.freeze(CORE_ADMIN_PAGES.filter((page) => {
    if (availableOperations === undefined) return true;
    return coreAdminPageOperations(page, capabilities, availableOperations).size > 0;
  }).map((page) => localizeCorePage(page, translator))), [availableOperations, capabilities, translator]);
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
  const queryOperation = page?.queryOperation;
  const pageOperations = useMemo(() => page === undefined
    ? new Set<CoreOperationId>()
    : coreAdminPageOperations(page, capabilities, availableOperations), [availableOperations, capabilities, page]);
  const extensionPage = extensionPages.find(({ id }) => id === currentItem?.id);
  const ExtensionPage = extensionPage?.render;
  const routeKey = currentItem?.id ?? props.currentPath;
  const authority = JSON.stringify([
    Object.keys(capabilities).filter((name) => capabilities[name] === true).sort(),
    availableOperations === undefined ? null : [...availableOperations].sort(),
  ]);
  const client = useMemo(() => createAdminPublicClient({
    apiBaseUrl: browserApiBaseUrl(props.apiBaseUrl),
    async fetch(input, init) {
      if (!verifySession()) throw new DOMException("Administration session changed.", "AbortError");
      const response = await globalThis.fetch(input, init);
      if (!verifySession()) throw new DOMException("Administration session changed.", "AbortError");
      return response;
    },
    ...(props.session.organizationId === undefined
      ? {}
      : { organizationId: props.session.organizationId }),
    ...(props.csrfToken === undefined ? {} : { csrfToken: props.csrfToken }),
    ...(props.csrfHeaderName === undefined ? {} : { csrfHeaderName: props.csrfHeaderName }),
  }), [props.apiBaseUrl, props.csrfHeaderName, props.csrfToken, props.session.organizationId, verifySession]);
  const [state, setState] = useState<AdminPageState>(
    props.initialState ?? Object.freeze({ status: "loading" }),
  );
  const mutations = useRef(new Map<string, AdminMutation>());
  const retry = useRef<() => Promise<void>>(async () => {});
  const contextGeneration = useRef(0);
  const operationGeneration = useRef(0);
  const operationController = useRef<Readonly<{ context: number; controller: AbortController }> | undefined>(undefined);
  const pendingMutation = useRef<number | undefined>(undefined);
  const stateContextGeneration = useRef(0);
  const effectContextGeneration = useRef(0);
  const activeContext = useRef({
    routeKey,
    client,
    authenticated: props.session.authenticated,
    principalId: props.session.principalId,
    organizationId: props.session.organizationId,
    authority,
  });
  if (
    activeContext.current.routeKey !== routeKey
    || activeContext.current.client !== client
    || activeContext.current.authenticated !== props.session.authenticated
    || activeContext.current.principalId !== props.session.principalId
    || activeContext.current.organizationId !== props.session.organizationId
    || activeContext.current.authority !== authority
  ) {
    activeContext.current = {
      routeKey,
      client,
      authenticated: props.session.authenticated,
      principalId: props.session.principalId,
      organizationId: props.session.organizationId,
      authority,
    };
    contextGeneration.current += 1;
    operationGeneration.current += 1;
    pendingMutation.current = undefined;
    mutations.current.clear();
    retry.current = async () => {};
  }
  const currentContextGeneration = contextGeneration.current;
  const operationSignal = useCallback((signal?: AbortSignal) => {
    operationController.current?.controller.abort();
    const controller = new AbortController();
    operationController.current = { context: currentContextGeneration, controller };
    return signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal]);
  }, [currentContextGeneration]);

  useEffect(() => () => {
    if (operationController.current?.context === currentContextGeneration) {
      operationController.current.controller.abort();
    }
  }, [currentContextGeneration]);
  const setCurrentState = useCallback((next: AdminPageState) => {
    if (contextGeneration.current !== currentContextGeneration || !verifySession()) return;
    stateContextGeneration.current = currentContextGeneration;
    setState(next);
  }, [currentContextGeneration, verifySession]);

  const load = useCallback(async (listCursors: readonly (string | undefined)[] = [undefined]) => {
    if (contextGeneration.current !== currentContextGeneration || pendingMutation.current !== undefined) return;
    if (page === undefined) return;
    const generation = operationGeneration.current + 1;
    operationGeneration.current = generation;
    if (queryOperation === undefined || !pageOperations.has(queryOperation)) {
      setCurrentState(Object.freeze({ status: "ready" }));
      return;
    }
    const cursor = listCursors.at(-1);
    retry.current = () => load(listCursors);
    setCurrentState(Object.freeze({ status: "loading" }));
    try {
      const data = await client.query(queryOperation, {
        signal: operationSignal(),
        ...(cursor === undefined ? {} : { query: { cursor } }),
      });
      if (
        contextGeneration.current !== currentContextGeneration
        || operationGeneration.current !== generation
      ) return;
      setCurrentState(Object.freeze({
        status: "ready",
        listCursors,
        ...(data === undefined ? {} : { data }),
      }));
    } catch (error) {
      if (
        contextGeneration.current !== currentContextGeneration
        || operationGeneration.current !== generation
      ) return;
      setCurrentState(failure(error));
    }
  }, [client, currentContextGeneration, operationSignal, page, pageOperations, queryOperation, setCurrentState]);

  const submit = useCallback(async (
    operationId: CoreOperationId,
    input: OperationInput,
  ) => {
    if (contextGeneration.current !== currentContextGeneration || pendingMutation.current !== undefined
      || !pageOperations.has(operationId)) return;
    const generation = operationGeneration.current + 1;
    operationGeneration.current = generation;
    const intent = JSON.stringify([operationId, input]);
    const mutation = mutations.current.get(intent) ?? client.createMutation(operationId);
    pendingMutation.current = generation;
    const retryable = mutation.resultPolicy === "APPLICATION";
    if (retryable) {
      mutations.current.set(intent, mutation);
      retry.current = () => submit(operationId, input);
    } else {
      retry.current = load;
    }
    setCurrentState(Object.freeze({ status: "loading" }));
    try {
      const data = await mutation.submit({ ...input, signal: operationSignal(input.signal) });
      if (
        contextGeneration.current !== currentContextGeneration
        || operationGeneration.current !== generation
      ) return;
      mutations.current.delete(intent);
      retry.current = load;
      setCurrentState(mutation.resultPolicy === "ONE_TIME_SECRET"
        ? oneTimeSecretState(data)
        : Object.freeze({
            status: "ready",
            ...(data === undefined ? {} : { data }),
          }));
    } catch (error) {
      if (
        contextGeneration.current !== currentContextGeneration
        || operationGeneration.current !== generation
      ) return;
      if (!retryable) retry.current = load;
      setCurrentState(failure(error, retryable));
    } finally {
      if (pendingMutation.current === generation) pendingMutation.current = undefined;
    }
  }, [client, currentContextGeneration, load, operationSignal, pageOperations, setCurrentState]);

  const query = useCallback(async (
    operationId: CoreOperationId,
    input: OperationInput,
  ) => {
    if (contextGeneration.current !== currentContextGeneration || pendingMutation.current !== undefined
      || !pageOperations.has(operationId)) return;
    const generation = operationGeneration.current + 1;
    operationGeneration.current = generation;
    retry.current = () => query(operationId, input);
    setCurrentState(Object.freeze({ status: "loading" }));
    try {
      const data = await client.query(operationId, { ...input, signal: operationSignal(input.signal) });
      if (
        contextGeneration.current !== currentContextGeneration
        || operationGeneration.current !== generation
      ) return;
      retry.current = load;
      setCurrentState(Object.freeze({
        status: "ready",
        ...(data === undefined ? {} : { data }),
      }));
    } catch (error) {
      if (
        contextGeneration.current !== currentContextGeneration
        || operationGeneration.current !== generation
      ) return;
      setCurrentState(failure(error));
    }
  }, [client, currentContextGeneration, load, operationSignal, pageOperations, setCurrentState]);

  useEffect(() => {
    const contextChanged = effectContextGeneration.current
      !== currentContextGeneration;
    effectContextGeneration.current = currentContextGeneration;
    retry.current = load;
    if (contextChanged || props.initialState === undefined) void load();
  }, [currentContextGeneration, load, props.initialState]);

  const visibleState = stateContextGeneration.current === currentContextGeneration
    ? state
    : Object.freeze({ status: "loading" } as const);

  return (
    <main ref={props.view} data-reserbase-admin="core" lang={translator.locale}>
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
              key={currentContextGeneration}
              page={page}
              capabilities={capabilities}
              {...(availableOperations === undefined ? {} : { availableOperations })}
              state={visibleState}
              onRetry={() => void retry.current()}
              onQuery={query}
              onListPage={(cursors) => void load(cursors)}
              onSubmit={submit}
              translator={translator}
            />
          ) : ExtensionPage !== undefined ? (
            <ExtensionPage
              key={currentContextGeneration}
              apiBaseUrl={props.apiBaseUrl}
              client={client}
              session={props.session}
              verifySession={verifySession}
            />
          ) : null}
        </div>
      )}
    </main>
  );
}
