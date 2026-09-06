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
  CORE_ADMIN_PAGES,
  CoreAdminPage,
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
}>) {
  const capabilities = props.session.authenticated
    ? props.session.capabilities
    : NO_CAPABILITIES;
  const extensionPages = props.extensionPages ?? NO_EXTENSION_PAGES;
  const navigation = useMemo(() => createAdminNavigation({
    mountPath: props.mountPath,
    capabilities,
    definitions: [
      ...CORE_ADMIN_PAGES,
      ...extensionPageDefinitions(extensionPages),
    ],
  }), [capabilities, extensionPages, props.mountPath]);
  const currentItem = navigation.find(({ href }) => href === props.currentPath)
    ?? (props.currentPath === props.mountPath ? navigation[0] : undefined);
  const page = CORE_ADMIN_PAGES.find(({ id }) => id === currentItem?.id);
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
        <h1>Reserbase administration</h1>
        <p>Locale: {props.session.locale}; timezone: {props.session.timeZone}</p>
      </header>
      {navigation.length === 0 ? (
        <p role="status">No administration sections are available.</p>
      ) : (
        <div>
          <nav aria-label="Administration">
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
            <p role="alert">This administration page is unavailable.</p>
          ) : page !== undefined ? (
            <CoreAdminPage
              page={page}
              capabilities={capabilities}
              state={state}
              onRetry={() => void retry.current()}
              onSubmit={submit}
            />
          ) : ExtensionPage !== undefined ? (
            <ExtensionPage client={client} session={props.session} />
          ) : null}
        </div>
      )}
    </main>
  );
}
