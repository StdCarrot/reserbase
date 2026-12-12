import { describe, expect, test, vi } from "vitest";

import {
  createAuthInteractionService,
  createAuthInteractionViewData,
} from "../src/index.js";

function identity() {
  return {
    verifyPassword: vi.fn(async () => true),
    issueSession: vi.fn(async () => ({
      expiresAt: "2026-07-24T00:00:00.000Z",
      sessionId: "session-1",
      token: "session-value-that-is-displayed-once",
    })),
    resetPassword: vi.fn(async () => {}),
    enrollTotp: vi.fn(async () => ({
      secret: "TOTPSECRET",
      uri: "otpauth://totp/Reserbase%3Aprincipal-1",
    })),
    verifyTotp: vi.fn(async () => true),
    issueRecoveryCodes: vi.fn(async () => [
      "recovery-one",
      "recovery-two",
    ]),
    consumeRecoveryCode: vi.fn(async () => true),
  };
}

describe("authentication interaction service", () => {
  test("accepts the base64url interaction identifiers issued by the OAuth provider", () => {
    expect(createAuthInteractionViewData({
      action: "/auth/interactions/consent",
      csrfToken: "csrf-token",
      interactionId: "_provider-interaction-id",
      kind: "SIGN_IN",
      title: "Sign in",
    })).toMatchObject({
      interactionId: "_provider-interaction-id",
    });
  });

  test("creates bounded view data and rejects open redirects", () => {
    const service = createAuthInteractionService({
      identity: identity(),
      interactionBasePath: "/api/reserbase/auth/interactions",
      externalProviders: [{
        id: "example",
        label: "Example identity",
        href: "/api/reserbase/auth/external/example",
      }],
      permissionVersion: async () => 3,
    });
    expect(service.view({
      csrfToken: "csrf-1",
      kind: "SIGN_IN",
      returnTo: "/admin/reserbase?from=signin",
    })).toEqual({
      action: "/api/reserbase/auth/interactions/sign-in",
      csrfToken: "csrf-1",
      externalProviders: [{
        id: "example",
        label: "Example identity",
        href: "/api/reserbase/auth/external/example",
      }],
      kind: "SIGN_IN",
      returnTo: "/admin/reserbase?from=signin",
      title: "Sign in",
    });
    expect(() => service.view({
      csrfToken: "csrf-1",
      kind: "SIGN_IN",
      returnTo: "https://evil.example.test/callback",
    })).toThrow("return path is invalid");
    expect(() => createAuthInteractionViewData({
      action: "/signin",
      csrfToken: "csrf",
      externalProviders: Array.from({ length: 17 }, (_, index) => ({
        id: `provider-${index}`,
        label: "Provider",
        href: "/provider",
      })),
      kind: "SIGN_IN",
      title: "Sign in",
    })).toThrow("provider view data is invalid");
    for (const href of ["/provider\nredirect", "/\t/other.example.test"]) {
      expect(() => createAuthInteractionViewData({
        action: "/signin",
        csrfToken: "csrf",
        externalProviders: [{ id: "unsafe", label: "Unsafe", href }],
        kind: "SIGN_IN",
        title: "Sign in",
      })).toThrow("provider view data is invalid");
    }
    expect(() => createAuthInteractionViewData({
      action: "/totp",
      csrfToken: "csrf",
      enrollment: {
        secret: "raw-unbounded-secret",
        uri: "https://evil.example.test/totp",
      },
      kind: "TOTP_ENROLLMENT",
      title: "Set up an authenticator",
    })).toThrow("enrollment view data is invalid");
  });

  test("uses the same identity commands for password and recovery sign-in without retaining secrets", async () => {
    const commands = identity();
    const permissionVersion = vi.fn(async () => 9);
    const service = createAuthInteractionService({
      identity: commands,
      interactionBasePath: "/auth/interactions",
      permissionVersion,
    });
    const password = "correct-password-marker";
    await expect(service.signIn({
      organizationId: "organization-1",
      password,
      principalId: "principal-1",
      rateLimitKey: "signin:principal-1",
    })).resolves.toMatchObject({ sessionId: "session-1" });
    expect(commands.verifyPassword).toHaveBeenCalledWith({
      password,
      principalId: "principal-1",
      rateLimitKey: "signin:principal-1",
    });
    expect(commands.issueSession).toHaveBeenCalledWith({
      expiresInSeconds: 43_200,
      organizationId: "organization-1",
      permissionVersion: 9,
      principalId: "principal-1",
      source: "PASSWORD",
    });

    await expect(service.recover({
      code: "recovery-one",
      principalId: "principal-1",
      rateLimitKey: "recovery:principal-1",
    })).resolves.toMatchObject({ sessionId: "session-1" });
    expect(commands.issueSession).toHaveBeenLastCalledWith({
      expiresInSeconds: 300,
      permissionVersion: 9,
      principalId: "principal-1",
      source: "RECOVERY",
    });
    expect(JSON.stringify(service)).not.toContain(password);
  });

  test("verifies an enrolled authenticator during password sign-in", async () => {
    const commands = { ...identity(), hasActiveTotp: vi.fn(async () => true) };
    const service = createAuthInteractionService({
      identity: commands,
      interactionBasePath: "/auth/interactions",
      permissionVersion: async () => 0,
    });
    const credentials = {
      password: "known-password",
      principalId: "principal-1",
      rateLimitKey: "signin:principal-1",
    };
    await expect(service.signIn(credentials)).resolves.toBeUndefined();
    expect(commands.issueSession).not.toHaveBeenCalled();
    await expect(service.signIn({ ...credentials, verificationCode: "123456" }))
      .resolves.toMatchObject({ sessionId: "session-1" });
    expect(commands.verifyTotp).toHaveBeenCalledWith({
      activeOnly: true,
      code: "123456",
      principalId: "principal-1",
    });
    const recovery = {
      ...credentials,
      verificationCode: "AAAAA-BBBBB-CCCCC-DDDDD",
    };
    commands.verifyPassword.mockResolvedValueOnce(false);
    await expect(service.signIn(recovery)).resolves.toBeUndefined();
    expect(commands.consumeRecoveryCode).not.toHaveBeenCalled();
    await expect(service.signIn(recovery)).resolves.toMatchObject({ sessionId: "session-1" });
    expect(commands.consumeRecoveryCode).toHaveBeenCalledWith({
      code: recovery.verificationCode,
      principalId: "principal-1",
      rateLimitKey: credentials.rateLimitKey,
    });
  });

  test("resets only the authenticated principal and completes TOTP before issuing recovery codes", async () => {
    const commands = identity();
    const service = createAuthInteractionService({
      identity: commands,
      interactionBasePath: "/auth/interactions",
      permissionVersion: async () => 0,
    });
    await service.resetPassword({
      authenticatedPrincipalId: "principal-1",
      password: "replacement-password",
    });
    expect(commands.resetPassword).toHaveBeenCalledWith({
      password: "replacement-password",
      principalId: "principal-1",
    });
    await expect(service.beginTotp({
      accountLabel: "principal-1",
      authenticatedPrincipalId: "principal-1",
      issuer: "Reserbase",
    })).resolves.toMatchObject({ secret: "TOTPSECRET" });
    await expect(service.confirmTotp({
      authenticatedPrincipalId: "principal-1",
      code: "123456",
    })).resolves.toEqual(["recovery-one", "recovery-two"]);
    expect(commands.issueRecoveryCodes).toHaveBeenCalledWith({
      principalId: "principal-1",
    });
  });

  test("does not issue another session when a recovery code is replayed", async () => {
    const commands = identity();
    commands.consumeRecoveryCode
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const service = createAuthInteractionService({
      identity: commands,
      interactionBasePath: "/auth/interactions",
      permissionVersion: async () => 0,
    });
    const input = {
      code: "recovery-one",
      principalId: "principal-1",
      rateLimitKey: "recovery:principal-1",
    };

    await expect(service.recover(input)).resolves.toMatchObject({
      sessionId: "session-1",
    });
    await expect(service.recover(input)).resolves.toBeUndefined();
    expect(commands.issueSession).toHaveBeenCalledOnce();
  });
});
