"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { CoreOperationId, OperationInput } from "@reserbase/sdk";

import { createAdminNavigation, type AdminCapabilities } from "./navigation.js";
import {
  CORE_ADMIN_PAGES,
  CoreAdminPage,
  type AdminPageState,
} from "./pages/core-pages.js";
import {
  AdminPublicClientError,
  createAdminPublicClient,
  type AdminMutation,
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
}>) {
  const capabilities = props.session.authenticated
    ? props.session.capabilities
    : NO_CAPABILITIES;
  const navigation = useMemo(() => createAdminNavigation({
    mountPath: props.mountPath,
    capabilities,
  }), [capabilities, props.mountPath]);
  const currentItem = navigation.find(({ href }) => href === props.currentPath)
    ?? (props.currentPath === props.mountPath ? navigation[0] : undefined);
  const page = CORE_ADMIN_PAGES.find(({ id }) => id === currentItem?.id);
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
          {page === undefined ? (
            <p role="alert">This administration page is unavailable.</p>
          ) : (
            <CoreAdminPage
              page={page}
              capabilities={capabilities}
              state={state}
              onRetry={() => void retry.current()}
              onSubmit={submit}
            />
          )}
        </div>
      )}
    </main>
  );
}
