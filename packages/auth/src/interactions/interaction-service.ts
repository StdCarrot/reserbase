import type { DefaultIdentityService } from "../default-identity-service.js";
import {
  createAuthInteractionViewData,
  type AuthInteractionKind,
  type ExternalProviderView,
} from "./view-data.js";

type IdentityCommands = Pick<
  DefaultIdentityService,
  | "verifyPassword"
  | "issueSession"
  | "resetPassword"
  | "enrollTotp"
  | "verifyTotp"
  | "issueRecoveryCodes"
  | "consumeRecoveryCode"
>;

function identifier(value: string, label: string) {
  if (
    typeof value !== "string"
    || value.trim() !== value
    || value.length === 0
    || Array.from(value).length > 64
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

function kindPath(kind: AuthInteractionKind) {
  switch (kind) {
    case "SIGN_IN": return "sign-in";
    case "PASSWORD_RESET": return "password-reset";
    case "TOTP_ENROLLMENT": return "totp";
    case "RECOVERY": return "recovery";
    case "OAUTH_CONSENT": return "consent";
  }
}

function title(kind: AuthInteractionKind) {
  switch (kind) {
    case "SIGN_IN": return "Sign in";
    case "PASSWORD_RESET": return "Reset password";
    case "TOTP_ENROLLMENT": return "Set up an authenticator";
    case "RECOVERY": return "Use a recovery code";
    case "OAUTH_CONSENT": return "Authorize access";
  }
}

export function createAuthInteractionService(options: Readonly<{
  identity: IdentityCommands;
  interactionBasePath: string;
  externalProviders?: readonly ExternalProviderView[];
  permissionVersion(input: Readonly<{
    organizationId?: string;
    principalId: string;
  }>): Promise<number>;
}>) {
  if (
    typeof options !== "object"
    || options === null
    || typeof options.identity?.verifyPassword !== "function"
    || typeof options.identity?.issueSession !== "function"
    || typeof options.identity?.resetPassword !== "function"
    || typeof options.identity?.enrollTotp !== "function"
    || typeof options.identity?.verifyTotp !== "function"
    || typeof options.identity?.issueRecoveryCodes !== "function"
    || typeof options.identity?.consumeRecoveryCode !== "function"
    || typeof options.permissionVersion !== "function"
    || !options.interactionBasePath.startsWith("/")
    || options.interactionBasePath.endsWith("/")
  ) {
    throw new TypeError("Authentication interaction service is invalid.");
  }
  const providers = Object.freeze([...(options.externalProviders ?? [])]);

  async function issueSession(input: Readonly<{
    organizationId?: string;
    principalId: string;
    source: "PASSWORD" | "RECOVERY";
  }>) {
    const permissionVersion = await options.permissionVersion({
      ...(input.organizationId === undefined
        ? {}
        : { organizationId: input.organizationId }),
      principalId: input.principalId,
    });
    return options.identity.issueSession({
      expiresInSeconds: 12 * 60 * 60,
      ...(input.organizationId === undefined
        ? {}
        : { organizationId: input.organizationId }),
      permissionVersion,
      principalId: input.principalId,
      source: input.source,
    });
  }

  return Object.freeze({
    view(input: Readonly<{
      csrfToken: string;
      kind: AuthInteractionKind;
      interactionId?: string;
      returnTo?: string;
      oauth?: Parameters<typeof createAuthInteractionViewData>[0]["oauth"];
      enrollment?: Parameters<
        typeof createAuthInteractionViewData
      >[0]["enrollment"];
      recoveryCodes?: readonly string[];
      errorCode?: string;
    }>) {
      return createAuthInteractionViewData({
        action: `${options.interactionBasePath}/${kindPath(input.kind)}`,
        csrfToken: input.csrfToken,
        externalProviders: input.kind === "SIGN_IN" ? providers : [],
        kind: input.kind,
        ...(input.interactionId === undefined
          ? {}
          : { interactionId: input.interactionId }),
        returnTo: input.returnTo,
        title: title(input.kind),
        ...(input.errorCode === undefined
          ? {}
          : { errorCode: input.errorCode }),
        ...(input.oauth === undefined ? {} : { oauth: input.oauth }),
        ...(input.enrollment === undefined
          ? {}
          : { enrollment: input.enrollment }),
        ...(input.recoveryCodes === undefined
          ? {}
          : { recoveryCodes: input.recoveryCodes }),
      });
    },

    async signIn(input: Readonly<{
      organizationId?: string;
      password: string;
      principalId: string;
      rateLimitKey: string;
    }>) {
      const principalId = identifier(input.principalId, "Principal identifier");
      if (!await options.identity.verifyPassword({
        password: input.password,
        principalId,
        rateLimitKey: input.rateLimitKey,
      })) {
        return undefined;
      }
      return issueSession({
        ...(input.organizationId === undefined
          ? {}
          : {
              organizationId: identifier(
                input.organizationId,
                "Organization identifier",
              ),
            }),
        principalId,
        source: "PASSWORD",
      });
    },

    async resetPassword(input: Readonly<{
      authenticatedPrincipalId: string;
      password: string;
    }>) {
      await options.identity.resetPassword({
        password: input.password,
        principalId: identifier(
          input.authenticatedPrincipalId,
          "Principal identifier",
        ),
      });
    },

    async beginTotp(input: Readonly<{
      accountLabel: string;
      authenticatedPrincipalId: string;
      issuer: string;
    }>) {
      return options.identity.enrollTotp({
        accountLabel: input.accountLabel,
        issuer: input.issuer,
        principalId: identifier(
          input.authenticatedPrincipalId,
          "Principal identifier",
        ),
      });
    },

    async confirmTotp(input: Readonly<{
      authenticatedPrincipalId: string;
      code: string;
    }>) {
      const principalId = identifier(
        input.authenticatedPrincipalId,
        "Principal identifier",
      );
      if (!await options.identity.verifyTotp({
        code: input.code,
        principalId,
      })) {
        return undefined;
      }
      return options.identity.issueRecoveryCodes({ principalId });
    },

    async recover(input: Readonly<{
      code: string;
      organizationId?: string;
      principalId: string;
      rateLimitKey: string;
    }>) {
      const principalId = identifier(input.principalId, "Principal identifier");
      if (!await options.identity.consumeRecoveryCode({
        code: input.code,
        principalId,
        rateLimitKey: input.rateLimitKey,
      })) {
        return undefined;
      }
      return issueSession({
        ...(input.organizationId === undefined
          ? {}
          : {
              organizationId: identifier(
                input.organizationId,
                "Organization identifier",
              ),
            }),
        principalId,
        source: "RECOVERY",
      });
    },
  });
}

export type AuthInteractionService = ReturnType<
  typeof createAuthInteractionService
>;
