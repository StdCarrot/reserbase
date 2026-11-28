import { BROWSER_SESSION_COOKIE_NAMES } from "@reserbase/core";

const COOKIE_VALUE = /^[\x21-\x2B\x2D-\x3A\x3C-\x7E]{1,4096}$/;
const CAPABILITY = /^[A-Za-z][A-Za-z0-9]{0,63}$/;

interface ClientSessionContext {
  readonly principal: Readonly<{
    kind: "anonymous" | "principal";
    principalId?: string;
  }>;
  readonly organizationId?: string;
  readonly sessionId?: string;
  readonly locale: string;
  readonly timeZone: string;
  readonly requestId: string;
  readonly permissions: readonly Readonly<{ permissionId: string }>[];
}

export interface ClientSession {
  readonly authenticated: boolean;
  readonly principalId?: string;
  readonly organizationId?: string;
  readonly locale: string;
  readonly timeZone: string;
  readonly requestId: string;
  readonly capabilities: Readonly<Record<string, boolean>>;
}

export function createClientSession(input: Readonly<{
  context: ClientSessionContext;
  capabilities: Readonly<Record<string, string>>;
}>): ClientSession {
  if (
    typeof input !== "object"
    || input === null
    || typeof input.context !== "object"
    || input.context === null
    || typeof input.capabilities !== "object"
    || input.capabilities === null
    || Array.isArray(input.capabilities)
  ) {
    throw new TypeError("Client session input is invalid.");
  }
  const entries = Object.entries(input.capabilities);
  if (
    entries.length > 128
    || entries.some(([capability, permissionId]) => (
      !CAPABILITY.test(capability)
      || typeof permissionId !== "string"
      || permissionId.length === 0
      || permissionId.length > 255
    ))
  ) {
    throw new TypeError("Client session capabilities are invalid.");
  }
  const granted = new Set(input.context.permissions.map(({ permissionId }) => (
    permissionId
  )));
  const capabilities = Object.freeze(Object.fromEntries(entries.map(
    ([capability, permissionId]) => [capability, granted.has(permissionId)],
  )));
  const principal = input.context.principal;
  const authenticated = principal.kind === "principal";
  if (authenticated && typeof principal.principalId !== "string") {
    throw new TypeError("Client session principal is invalid.");
  }
  return Object.freeze({
    authenticated,
    ...(authenticated ? { principalId: principal.principalId } : {}),
    ...(input.context.organizationId === undefined
      ? {}
      : { organizationId: input.context.organizationId }),
    locale: input.context.locale,
    timeZone: input.context.timeZone,
    requestId: input.context.requestId,
    capabilities,
  });
}

export function createSessionCookie(
  value: string,
  options: Readonly<{ maxAgeSeconds?: number }> = {},
) {
  if (
    typeof value !== "string"
    || !COOKIE_VALUE.test(value)
    || (
      options.maxAgeSeconds !== undefined
      && (
        !Number.isSafeInteger(options.maxAgeSeconds)
        || options.maxAgeSeconds < 0
        || options.maxAgeSeconds > 31_536_000
      )
    )
  ) {
    throw new TypeError("Session cookie input is invalid.");
  }
  return [
    `${BROWSER_SESSION_COOKIE_NAMES[1]}=${value}`,
    "Path=/",
    ...(options.maxAgeSeconds === undefined
      ? []
      : [`Max-Age=${options.maxAgeSeconds}`]),
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
  ].join("; ");
}
