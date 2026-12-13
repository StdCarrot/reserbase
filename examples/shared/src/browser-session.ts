export const CUSTOMER_SESSION_HEADER = "x-reserbase-example-session";
export const CUSTOMER_SESSION_PATH = "/browser-session";
const ANONYMOUS_SESSION = "anonymous";
const SESSION_CHANGE_EVENT = "reserbase:sessionchange";
const SESSION_CHECK_TIMEOUT_MS = 4_000;

interface BrowserSessionSnapshot {
  readonly generation?: string;
  readonly checking: boolean;
}

export const PENDING_BROWSER_SESSION: BrowserSessionSnapshot = Object.freeze({ checking: true });

export function createBrowserSessionObserver(apiPath: string) {
  let snapshot = PENDING_BROWSER_SESSION;
  return {
    getSnapshot: () => snapshot,
    getServerSnapshot: () => PENDING_BROWSER_SESSION,
    subscribe(listener: () => void) {
      let request: AbortController | undefined;
      let retryAt = 0;
      const cookieStore = (window as Window & { cookieStore?: EventTarget }).cookieStore;
      const publish = (next: BrowserSessionSnapshot) => {
        if (next.generation === snapshot.generation && next.checking === snapshot.checking) return;
        snapshot = next;
        listener();
      };
      const check = async (hideWhileChecking: boolean) => {
        if (!hideWhileChecking && (request !== undefined || Date.now() < retryAt)) return;
        if (hideWhileChecking) publish({ ...snapshot, checking: true });
        request?.abort();
        const controller = new AbortController();
        request = controller;
        if (document.visibilityState === "hidden") {
          request = undefined;
          return;
        }
        const timeout = window.setTimeout(() => {
          request = undefined;
          controller.abort();
          publish({ ...snapshot, checking: true });
        }, SESSION_CHECK_TIMEOUT_MS);
        controller.signal.addEventListener("abort", () => window.clearTimeout(timeout), { once: true });
        try {
          const response = await fetch(new Request(`${window.location.origin}${apiPath}${CUSTOMER_SESSION_PATH}`, {
            cache: "no-store", credentials: "same-origin", redirect: "error", signal: controller.signal,
          }));
          if (controller.signal.aborted) return;
          if (response.status === 429) {
            const retryDelay = Number(response.headers.get("retry-after")) * 1_000;
            if (Number.isSafeInteger(retryDelay) && retryDelay > 0) retryAt = Date.now() + retryDelay;
          }
          if (!response.ok || response.redirected) throw new TypeError("The session could not be checked.");
          const { generation } = await response.json() as { generation?: unknown };
          if (typeof generation !== "string"
            || (generation !== ANONYMOUS_SESSION && !/^[A-Za-z0-9_-]{43}$/u.test(generation))) {
            throw new TypeError("The session generation is invalid.");
          }
          if (!controller.signal.aborted) {
            retryAt = 0;
            publish({ generation, checking: false });
          }
        } catch {
          if (!controller.signal.aborted) publish({ ...snapshot, checking: true });
        } finally {
          window.clearTimeout(timeout);
          if (request === controller) request = undefined;
        }
      };
      const resume = () => void check(true);
      const recheck = () => { if (document.visibilityState !== "hidden") void check(false); };
      const sessionChanged = (event: Event) => {
        const change = event as Event & { changed?: readonly { name: string }[]; deleted?: readonly { name: string }[] };
        if ([...(change.changed ?? []), ...(change.deleted ?? [])].some(({ name }) => (
          name === "__Host-reserbase.csrf" || name === "reserbase.organization"
        ))) resume();
      };
      window.addEventListener("focus", resume);
      window.addEventListener("pageshow", resume);
      window.addEventListener(SESSION_CHANGE_EVENT, resume);
      document.addEventListener("visibilitychange", resume);
      cookieStore?.addEventListener("change", sessionChanged);
      const timer = window.setInterval(recheck, 2_000);
      resume();
      return () => {
        request?.abort();
        window.clearInterval(timer);
        window.removeEventListener("focus", resume);
        window.removeEventListener("pageshow", resume);
        window.removeEventListener(SESSION_CHANGE_EVENT, resume);
        document.removeEventListener("visibilitychange", resume);
        cookieStore?.removeEventListener("change", sessionChanged);
      };
    },
  };
}

export function customerRequestHeaders(generation: string): Readonly<Record<string, string>> {
  const csrfCookieName = "__Host-reserbase.csrf=";
  const csrf = document.cookie.split(/;\s*/u).find((cookie) => cookie.startsWith(csrfCookieName))
    ?.slice(csrfCookieName.length);
  return {
    [CUSTOMER_SESSION_HEADER]: generation,
    ...(csrf === undefined ? {} : { "x-csrf-token": csrf }),
  };
}

export async function customerBrowserFetch(input: RequestInfo | URL, init?: RequestInit) {
  const response = await fetch(input, init);
  if (response.status === 409 && response.headers.get(CUSTOMER_SESSION_HEADER) === "changed") {
    window.dispatchEvent(new Event(SESSION_CHANGE_EVENT));
  }
  return response;
}

export async function submitCustomerIntent<T>(
  pending: Map<string, string>,
  intent: unknown,
  submit: (idempotencyKey: string) => Promise<T>,
) {
  const fingerprint = JSON.stringify(intent);
  const key = pending.get(fingerprint) ?? crypto.randomUUID();
  pending.set(fingerprint, key);
  const result = await submit(key);
  pending.delete(fingerprint);
  return result;
}
