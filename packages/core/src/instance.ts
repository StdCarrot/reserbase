import type { AuthAdapter, AuthManagementCapability } from "./ports/auth-adapter.js";
import type { AnonymousPrincipal, Principal } from "./principal.js";
import type { ReserbaseRequestContext } from "./request-context.js";
import { StableError } from "./errors.js";

export const packageName = "@reserbase/core" as const;
const packageVersion = "0.1.0";

export type ProbeComponentStatus = "available" | "degraded" | "unavailable";

export interface ProbeComponentResult {
  readonly name: string;
  readonly status: ProbeComponentStatus;
  readonly errorCode?: string;
}

export interface ProbeResult {
  readonly components: readonly ProbeComponentResult[];
}

export interface ProbePort {
  check(signal?: AbortSignal): Promise<ProbeResult>;
}

export interface RequestEnvironment {
  readonly locale: string;
  readonly timeZone: string;
  readonly requestId: string;
}

export interface RequestEnvironmentResolver {
  resolve(request: Request): Promise<RequestEnvironment>;
}

export interface ReserbaseConfig {
  readonly authAdapter: AuthAdapter;
  readonly requestEnvironment: RequestEnvironmentResolver;
  readonly healthProbe: ProbePort;
  readonly readinessProbe: ProbePort;
}

export interface CompatibilityMetadata {
  readonly packageName: typeof packageName;
  readonly packageVersion: typeof packageVersion;
}

export interface ReserbaseInstance {
  readonly compatibility: CompatibilityMetadata;
  readonly authManagementCapabilities?: readonly AuthManagementCapability[];
  resolveRequestContext(request: Request): Promise<ReserbaseRequestContext>;
  health(): Promise<ProbeResult>;
  readiness(signal?: AbortSignal): Promise<ProbeResult>;
}

const STABLE_CODE = /^[A-Za-z0-9]+(?:[._:-][A-Za-z0-9]+)*$/;
const PROBE_STATUSES: readonly ProbeComponentStatus[] = [
  "available",
  "degraded",
  "unavailable",
];
const AUTH_MANAGEMENT_CAPABILITIES = Object.freeze([
  "manage-users",
  "manage-sessions",
  "manage-credentials",
  "manage-clients",
  "manage-signing-keys",
] as const);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function copyDenseArray<T>(
  values: readonly unknown[],
  invalid: () => never,
  copyEntry: (value: unknown) => T,
): readonly T[] {
  const copy: T[] = [];

  for (let index = 0; index < values.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(values, String(index));
    if (descriptor === undefined || !("value" in descriptor)) {
      invalid();
    }
    copy.push(copyEntry(descriptor.value));
  }

  return Object.freeze(copy);
}

function invalidConfiguration(port: string): never {
  throw new StableError(
    "CORE_CONFIGURATION_INVALID",
    "Reserbase core configuration is invalid.",
    { details: { port } },
  );
}

function validateConfig(config: unknown): readonly AuthManagementCapability[] {
  if (!isRecord(config)) {
    invalidConfiguration("config");
  }
  const authAdapter = config.authAdapter;
  if (
    !isRecord(authAdapter)
    || typeof authAdapter.resolve !== "function"
    || typeof authAdapter.revokeSession !== "function"
    || !Array.isArray(authAdapter.managementCapabilities)
  ) {
    invalidConfiguration("authAdapter");
  }
  const authManagementCapabilities = copyDenseArray(
    authAdapter.managementCapabilities,
    () => invalidConfiguration("authAdapter"),
    (capability) => {
      if (
        typeof capability !== "string"
        || !AUTH_MANAGEMENT_CAPABILITIES.includes(
          capability as (typeof AUTH_MANAGEMENT_CAPABILITIES)[number],
        )
      ) {
        invalidConfiguration("authAdapter");
      }
      return capability as AuthManagementCapability;
    },
  );
  if (
    !isRecord(config.requestEnvironment)
    || typeof config.requestEnvironment.resolve !== "function"
  ) {
    invalidConfiguration("requestEnvironment");
  }
  if (!isRecord(config.healthProbe) || typeof config.healthProbe.check !== "function") {
    invalidConfiguration("healthProbe");
  }
  if (!isRecord(config.readinessProbe) || typeof config.readinessProbe.check !== "function") {
    invalidConfiguration("readinessProbe");
  }
  return authManagementCapabilities;
}

function invalidRequestContext(field: string): never {
  throw new StableError(
    "REQUEST_CONTEXT_INVALID",
    "A request-context port returned invalid data.",
    { details: { field } },
  );
}

function copyPrincipal(value: unknown): Principal | AnonymousPrincipal {
  if (!isRecord(value)) {
    invalidRequestContext("principal");
  }
  if (value.kind === "anonymous") {
    return Object.freeze({ kind: "anonymous" });
  }
  if (value.kind === "principal" && isNonEmpty(value.principalId)) {
    return Object.freeze({
      kind: "principal",
      principalId: value.principalId,
    });
  }
  invalidRequestContext("principal");
}

function optionalIdentifier(value: unknown, field: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isNonEmpty(value)) {
    invalidRequestContext(field);
  }
  return value;
}

function createRequestContext(
  auth: unknown,
  environment: unknown,
): ReserbaseRequestContext {
  if (!isRecord(auth) || !Array.isArray(auth.permissions)) {
    invalidRequestContext("auth");
  }
  if (!isRecord(environment)) {
    invalidRequestContext("requestEnvironment");
  }

  const permissions = copyDenseArray(
    auth.permissions,
    () => invalidRequestContext("permissionId"),
    (permission) => {
      if (!isRecord(permission) || !isNonEmpty(permission.permissionId)) {
        invalidRequestContext("permissionId");
      }
      return Object.freeze({ permissionId: permission.permissionId });
    },
  );
  const principal = copyPrincipal(auth.principal);
  const organizationId = optionalIdentifier(auth.organizationId, "organizationId");
  const sessionId = optionalIdentifier(auth.sessionId, "sessionId");
  const authenticationMethod = auth.authenticationMethod;
  if (authenticationMethod !== undefined
    && authenticationMethod !== "interactive" && authenticationMethod !== "delegated") {
    invalidRequestContext("authenticationMethod");
  }
  if (!isNonEmpty(environment.locale)) {
    invalidRequestContext("locale");
  }
  if (!isNonEmpty(environment.timeZone)) {
    invalidRequestContext("timeZone");
  }
  if (!isNonEmpty(environment.requestId)) {
    invalidRequestContext("requestId");
  }

  return Object.freeze({
    principal,
    organizationId,
    sessionId,
    ...(authenticationMethod === undefined ? {} : { authenticationMethod }),
    locale: environment.locale,
    timeZone: environment.timeZone,
    permissions,
    requestId: environment.requestId,
  });
}

function invalidProbeResult(field: string): never {
  throw new StableError(
    "PROBE_RESULT_INVALID",
    "An operational probe returned invalid data.",
    { details: { field } },
  );
}

function copyProbeResult(value: unknown): ProbeResult {
  if (!isRecord(value) || !Array.isArray(value.components)) {
    invalidProbeResult("components");
  }

  const components = copyDenseArray(
    value.components,
    () => invalidProbeResult("component"),
    (component) => {
      if (
        !isRecord(component)
        || !isNonEmpty(component.name)
        || !PROBE_STATUSES.includes(component.status as ProbeComponentStatus)
        || (
          component.errorCode !== undefined
          && (
            typeof component.errorCode !== "string"
            || !STABLE_CODE.test(component.errorCode)
          )
        )
      ) {
        invalidProbeResult("component");
      }

      return Object.freeze({
        name: component.name,
        status: component.status as ProbeComponentStatus,
        ...(component.errorCode === undefined
          ? {}
          : { errorCode: component.errorCode as string }),
      });
    },
  );

  return Object.freeze({ components });
}

export function createReserbase(config: ReserbaseConfig): ReserbaseInstance {
  const authManagementCapabilities = validateConfig(config);

  const authAdapter = config.authAdapter;
  const requestEnvironment = config.requestEnvironment;
  const healthProbe = config.healthProbe;
  const readinessProbe = config.readinessProbe;
  const compatibility: CompatibilityMetadata = Object.freeze({
    packageName,
    packageVersion,
  });

  return Object.freeze({
    compatibility,
    authManagementCapabilities,
    async resolveRequestContext(request: Request) {
      const [auth, environment] = await Promise.all([
        authAdapter.resolve(request),
        requestEnvironment.resolve(request),
      ]);

      return createRequestContext(auth, environment);
    },
    async health() {
      return copyProbeResult(await healthProbe.check());
    },
    async readiness(signal?: AbortSignal) {
      const result = signal === undefined
        ? await readinessProbe.check()
        : await readinessProbe.check(signal);
      return copyProbeResult(result);
    },
  });
}
