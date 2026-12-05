import type { DefaultIdentityService } from "../default-identity-service.js";
import { validateRecoveryCode } from "../credentials/recovery-code.js";
import { recentInteractiveSessionSeconds, type IssuedSession } from "../sessions/session-service.js";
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
> & Partial<Pick<
  DefaultIdentityService,
  | "beginInteractiveTotp"
  | "confirmInteractiveTotp"
  | "hasActiveTotp"
  | "issueInteractivePasswordSession"
  | "issueInteractiveRecoverySession"
  | "resolveEnrollmentSession"
  | "resolveRecentSession"
  | "resolveSession"
>>;

type InteractiveOperation = "PASSWORD_RESET" | "TOTP_ENROLLMENT" | "OAUTH_CONSENT";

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
      expiresInSeconds: input.source === "RECOVERY"
        ? recentInteractiveSessionSeconds
        : 12 * 60 * 60,
      ...(input.organizationId === undefined
        ? {}
        : { organizationId: input.organizationId }),
      permissionVersion,
      principalId: input.principalId,
      source: input.source,
    });
  }

  return Object.freeze({
    async resolveInteractiveSession(input: Readonly<{
      kind: InteractiveOperation;
      token: string;
    }>) {
      const session = input.kind === "OAUTH_CONSENT"
        ? await options.identity.resolveSession?.({ token: input.token })
        : (await options.identity.resolveRecentSession?.({ token: input.token }))
          ?? (input.kind === "TOTP_ENROLLMENT"
            ? await options.identity.resolveEnrollmentSession?.({ token: input.token })
            : undefined);
      if (session === undefined) return undefined;
      if (
        input.kind !== "OAUTH_CONSENT"
        && session.source === "PASSWORD"
        && typeof options.identity.hasActiveTotp !== "function"
      ) return undefined;
      if (
        session.source !== "PASSWORD"
        && !(session.source === "RECOVERY" && input.kind === "PASSWORD_RESET")
        && !(session.source === "EXTERNAL" && input.kind === "OAUTH_CONSENT")
      ) return undefined;
      const currentVersion = await options.permissionVersion({
        principalId: session.principalId,
        ...(session.organizationId === undefined ? {} : { organizationId: session.organizationId }),
      });
      return currentVersion === session.permissionVersion ? session : undefined;
    },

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
      requestId?: string;
      verificationCode?: string;
    }>): Promise<(IssuedSession & Readonly<{ enrollmentRequired?: true; factorProof?: string }>) | undefined> {
      const principalId = identifier(input.principalId, "Principal identifier");
      if (options.identity.issueInteractivePasswordSession !== undefined) {
        const organizationId = input.organizationId === undefined
          ? undefined
          : identifier(input.organizationId, "Organization identifier");
        const sessionContext = {
          principalId, ...(organizationId === undefined ? {} : { organizationId }),
        };
        return options.identity.issueInteractivePasswordSession({
          ...input,
          ...sessionContext,
          expiresInSeconds: 12 * 60 * 60,
          permissionVersion: await options.permissionVersion(sessionContext),
        });
      }
      if (!await options.identity.verifyPassword({
        password: input.password,
        principalId,
        rateLimitKey: input.rateLimitKey,
      })) {
        return undefined;
      }
      if (await options.identity.hasActiveTotp?.({ principalId })) {
        const code = input.verificationCode;
        if (code === undefined) return undefined;
        const verified = validateRecoveryCode(code) === undefined
          ? await options.identity.verifyTotp({
            activeOnly: true,
            code,
            principalId,
          })
          : await options.identity.consumeRecoveryCode({
            code,
            principalId,
            rateLimitKey: input.rateLimitKey,
          });
        if (!verified) return undefined;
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
      requestId?: string;
      interactiveSession?: Parameters<DefaultIdentityService["resetPassword"]>[0]["interactiveSession"];
    }>) {
      await options.identity.resetPassword({
        password: input.password,
        ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
        ...(input.interactiveSession === undefined
          ? {}
          : { interactiveSession: input.interactiveSession }),
        principalId: identifier(
          input.authenticatedPrincipalId,
          "Principal identifier",
        ),
      });
    },

    async beginTotp(input: Readonly<{
      accountLabel: string;
      accountProof?: string;
      factorProof?: string;
      authenticatedPrincipalId: string;
      issuer: string;
      sessionId?: string;
    }>) {
      if (input.sessionId !== undefined) {
        return options.identity.beginInteractiveTotp?.({
          ...(input.accountProof === undefined ? {} : { accountProof: input.accountProof }),
          ...(input.factorProof === undefined ? {} : { factorProof: input.factorProof }),
          issuer: input.issuer,
          principalId: input.authenticatedPrincipalId,
          sessionId: input.sessionId,
        });
      }
      return options.identity.enrollTotp({
        accountLabel: input.accountLabel,
        issuer: input.issuer,
        requireInactive: true,
        principalId: identifier(
          input.authenticatedPrincipalId,
          "Principal identifier",
        ),
      });
    },

    async confirmTotp(input: Readonly<{
      authenticatedPrincipalId: string;
      challenge?: string;
      code: string;
      enrollmentOnly?: boolean;
      requestId?: string;
      sessionId?: string;
    }>) {
      const principalId = identifier(
        input.authenticatedPrincipalId,
        "Principal identifier",
      );
      if (input.sessionId !== undefined) {
        return input.challenge === undefined ? undefined : options.identity.confirmInteractiveTotp?.({
          challenge: input.challenge,
          code: input.code,
          enrollmentOnly: input.enrollmentOnly,
          principalId,
          requestId: input.requestId,
          sessionId: input.sessionId,
        });
      }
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
      requestId?: string;
    }>) {
      const principalId = identifier(input.principalId, "Principal identifier");
      if (options.identity.issueInteractiveRecoverySession !== undefined) {
        const organizationId = input.organizationId === undefined
          ? undefined
          : identifier(input.organizationId, "Organization identifier");
        const sessionContext = {
          principalId, ...(organizationId === undefined ? {} : { organizationId }),
        };
        return options.identity.issueInteractiveRecoverySession({
          ...input,
          ...sessionContext,
          permissionVersion: await options.permissionVersion(sessionContext),
        });
      }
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
