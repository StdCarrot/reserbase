export type AuthInteractionKind =
  | "SIGN_IN"
  | "PASSWORD_RESET"
  | "TOTP_ENROLLMENT"
  | "RECOVERY"
  | "OAUTH_CONSENT";

export type ExternalProviderView = Readonly<{
  id: string;
  label: string;
  href: string;
}>;

export type AuthInteractionViewData = Readonly<{
  action: string;
  csrfToken: string;
  externalProviders: readonly ExternalProviderView[];
  kind: AuthInteractionKind;
  interactionId?: string;
  returnTo: string;
  title: string;
  errorCode?: string;
  oauth?: Readonly<{
    clientId: string;
    clientName: string;
    interactionId: string;
    scopes: readonly string[];
  }>;
  enrollment?: Readonly<{
    challenge?: string;
    secret: string;
    uri: string;
  }>;
  recoveryCodes?: readonly string[];
}>;

const identifier = /^[A-Za-z0-9_-][A-Za-z0-9._~-]{0,63}$/u;

function text(value: string, label: string, maximum: number) {
  if (
    typeof value !== "string"
    || value.trim() !== value
    || value.length === 0
    || Array.from(value).length > maximum
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

export function safeRelativeReturnTo(value: string | undefined) {
  if (value === undefined || value === "") return "/";
  if (
    !value.startsWith("/")
    || value.startsWith("//")
    || value.includes("\\")
    || value.includes("\r")
    || value.includes("\n")
    || value.length > 2_048
  ) {
    throw new TypeError("Authentication return path is invalid.");
  }
  const parsed = new URL(value, "https://reserbase.invalid");
  if (parsed.origin !== "https://reserbase.invalid") {
    throw new TypeError("Authentication return path is invalid.");
  }
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

export function createAuthInteractionViewData(input: Readonly<{
  action: string;
  csrfToken: string;
  externalProviders?: readonly ExternalProviderView[];
  kind: AuthInteractionKind;
  interactionId?: string;
  returnTo?: string;
  title: string;
  errorCode?: string;
  oauth?: AuthInteractionViewData["oauth"];
  enrollment?: AuthInteractionViewData["enrollment"];
  recoveryCodes?: readonly string[];
}>): AuthInteractionViewData {
  let action: string;
  try {
    action = safeRelativeReturnTo(input.action);
  } catch {
    throw new TypeError("Authentication interaction view is invalid.");
  }
  if (
    ![
      "SIGN_IN",
      "PASSWORD_RESET",
      "TOTP_ENROLLMENT",
      "RECOVERY",
      "OAUTH_CONSENT",
    ].includes(input.kind)
    || action !== input.action
  ) {
    throw new TypeError("Authentication interaction view is invalid.");
  }
  if (
    input.interactionId !== undefined
    && !identifier.test(input.interactionId)
  ) {
    throw new TypeError("Authentication interaction identifier is invalid.");
  }
  const csrfToken = text(input.csrfToken, "CSRF token", 255);
  const providers = input.externalProviders ?? [];
  if (
    !Array.isArray(providers)
    || providers.length > 16
    || providers.some((provider) => (
      typeof provider !== "object"
      || provider === null
      || !identifier.test(provider.id)
      || typeof provider.label !== "string"
      || provider.label.length === 0
      || provider.label.length > 128
      || typeof provider.href !== "string"
      || !provider.href.startsWith("/")
      || provider.href.startsWith("//")
      || provider.href.includes("\\")
      || provider.href.includes("\t")
      || provider.href.includes("\r")
      || provider.href.includes("\n")
      || provider.href.length > 2_048
    ))
    || new Set(providers.map(({ id }) => id)).size !== providers.length
  ) {
    throw new TypeError("External provider view data is invalid.");
  }
  if (
    input.oauth !== undefined
    && (
      !identifier.test(input.oauth.clientId)
      || !identifier.test(input.oauth.interactionId)
      || typeof input.oauth.clientName !== "string"
      || input.oauth.clientName.length === 0
      || input.oauth.clientName.length > 128
      || !Array.isArray(input.oauth.scopes)
      || input.oauth.scopes.length > 32
      || input.oauth.scopes.some((scope) => (
        typeof scope !== "string"
        || scope.length === 0
        || scope.length > 128
      ))
      || new Set(input.oauth.scopes).size !== input.oauth.scopes.length
    )
  ) {
    throw new TypeError("OAuth consent view data is invalid.");
  }
  if (
    input.enrollment !== undefined
    && (
      typeof input.enrollment !== "object"
      || input.enrollment === null
      || (input.enrollment.challenge !== undefined && (
        typeof input.enrollment.challenge !== "string"
        || !/^[A-Za-z0-9_.-]{1,2048}$/u.test(input.enrollment.challenge)
      ))
      || typeof input.enrollment.secret !== "string"
      || !/^[A-Z2-7]{16,256}$/u.test(input.enrollment.secret)
      || typeof input.enrollment.uri !== "string"
      || input.enrollment.uri.length > 2_048
      || !input.enrollment.uri.startsWith("otpauth://totp/")
    )
  ) {
    throw new TypeError("Authenticator enrollment view data is invalid.");
  }
  if (
    input.recoveryCodes !== undefined
    && (
      !Array.isArray(input.recoveryCodes)
      || input.recoveryCodes.length > 20
      || input.recoveryCodes.some((code) => (
        typeof code !== "string" || code.length > 128
      ))
    )
  ) {
    throw new TypeError("Recovery-code view data is invalid.");
  }
  return Object.freeze({
    action,
    csrfToken,
    externalProviders: Object.freeze(providers.map((provider) => (
      Object.freeze({ ...provider })
    ))),
    kind: input.kind,
    ...(input.interactionId === undefined
      ? {}
      : { interactionId: input.interactionId }),
    returnTo: safeRelativeReturnTo(input.returnTo),
    title: text(input.title, "Interaction title", 128),
    ...(input.errorCode === undefined ? {} : {
      errorCode: text(input.errorCode, "Interaction error code", 128),
    }),
    ...(input.oauth === undefined ? {} : {
      oauth: Object.freeze({
        ...input.oauth,
        scopes: Object.freeze([...input.oauth.scopes]),
      }),
    }),
    ...(input.enrollment === undefined ? {} : {
      enrollment: Object.freeze({ ...input.enrollment }),
    }),
    ...(input.recoveryCodes === undefined ? {} : {
      recoveryCodes: Object.freeze([...input.recoveryCodes]),
    }),
  });
}
